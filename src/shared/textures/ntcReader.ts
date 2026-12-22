// Zero-dependency NVIDIA RTX Neural Texture Compression (.ntc / NTEX v0x100 / schema v3) binary parser.
// Supports BOTH full-file parsing and progressive HTTP Range streaming:
//   - Range 1 (~16 KiB): FileHeader + JSON + all 4 layers of INT8 MLP weights
//   - Range 2 (~512 KiB): Coarse latent tail (latentMips 2..7 -> covers colorMips 512px..1px)
//   - Range 3 (~7.5 MiB, on demand): High-res latents (latentMips 0..1 -> unlocks 1K/2K/4K)

export const NTC_FILE_SIGNATURE = 0x5845544e; // 'NTEX'
export const NTC_FILE_VERSION = 0x100;
export const NTC_MAX_MIPS = 16;
export const NTC_MAX_CHANNELS = 16;
export const NTC_MAX_NEURAL_MIPS = 8;
export const NTC_FEATURES_PER_LAYER = 4;
export const NTC_MLP_LAYERS = 4;
export const NTC_MLP_FEATURES = 16;
export const NTC_MLP_POS_ENC_WAVES = 3;
export const NTC_MLP_INPUT_CHANNELS = 48;
export const NTC_MLP_HIDDEN0_CHANNELS = 64;
export const NTC_MLP_HIDDEN1_CHANNELS = 48;
export const NTC_MLP_HIDDEN2_CHANNELS = 32;
export const NTC_MLP_OUTPUT_CHANNELS = 16;

// Total packed INT8 MLP size: 4 layers (48->64->48->32->16) with int8 weights, f32 scales, i32 biases.
export const NTC_INT8_MLP_BYTES = 9472;
export const NTC_INT8_MLP_WORDS = NTC_INT8_MLP_BYTES / 4; // 2368 u32 words
export const NTC_WEIGHT_TEXELS_PER_MATERIAL = NTC_INT8_MLP_BYTES / 16; // 592 rgba32uint texels
export const NTC_INITIAL_HEADER_PROBE_BYTES = 24576; // 24 KiB comfortably holds 40B header + ~5KiB JSON + 9.25KiB INT8 weights

export const NTC_COLOR_SPACE_LINEAR = 0;
export const NTC_COLOR_SPACE_SRGB = 1;
export const NTC_COLOR_SPACE_HLG = 2;

export const NTC_LAYER_DIMS: readonly (readonly [number, number])[] = [
  [NTC_MLP_INPUT_CHANNELS, NTC_MLP_HIDDEN0_CHANNELS],
  [NTC_MLP_HIDDEN0_CHANNELS, NTC_MLP_HIDDEN1_CHANNELS],
  [NTC_MLP_HIDDEN1_CHANNELS, NTC_MLP_HIDDEN2_CHANNELS],
  [NTC_MLP_HIDDEN2_CHANNELS, NTC_MLP_OUTPUT_CHANNELS],
];

export interface NtcByteRange {
  readonly startByte: number;
  readonly endByteExclusive: number;
}

export interface NtcLatentMipLayout {
  readonly width: number;
  readonly height: number;
  readonly layerRanges: readonly NtcByteRange[];
}

export interface NtcColorMipMeta {
  readonly width: number;
  readonly height: number;
  readonly latentMip: number;
  readonly positionLod: number;
  readonly positionScale: number;
}

export interface NtcLatentMipData {
  readonly width: number;
  readonly height: number;
  readonly layersRgba8: readonly Uint8Array[];
}

export interface NtcLatentPatchBounds {
  readonly ox: number;
  readonly oy: number;
  readonly pw: number;
  readonly ph: number;
}

export interface ParsedNtcTilePatch {
  readonly numLayers: number;
  readonly latentMip0: number;
  readonly ox0: number;
  readonly oy0: number;
  readonly pw0: number;
  readonly ph0: number;
  readonly ox1: number;
  readonly oy1: number;
  readonly pw1: number;
  readonly ph1: number;
  readonly layers0Rgba8: readonly Uint8Array[];
  readonly layers1Rgba8: readonly Uint8Array[];
}

export interface NtcTextureChannelDesc {
  readonly name: string;
  readonly firstChannel: number;
  readonly numChannels: number;
  readonly rgbColorSpace: number;
  readonly alphaColorSpace: number;
}

export interface NtcLayerWordOffsets {
  readonly weightWords: readonly [number, number, number, number];
  readonly scaleWords: readonly [number, number, number, number];
  readonly biasWords: readonly [number, number, number, number];
}

export interface ParsedNtcHeader {
  readonly width: number;
  readonly height: number;
  readonly numChannels: number;
  readonly numColorMips: number;
  readonly numFeatures: number;
  readonly numLatentLayers: number;
  readonly latentWidth: number;
  readonly latentHeight: number;
  readonly colorMips: readonly NtcColorMipMeta[];
  readonly latentMipLayouts: readonly NtcLatentMipLayout[];
  readonly textures: readonly NtcTextureChannelDesc[];
  readonly channelColorSpacesPacked: number;
  readonly validChannelMask: number;
  readonly rawInt8WeightWords: Uint32Array;
  readonly rawLayerWordOffsets: NtcLayerWordOffsets;
  readonly interleavedWeightTexels: Uint32Array;
  readonly headerAndWeightsEndByte: number;
  readonly totalFileBytes: number;
  /** First latent mip index included in the coarse resident tail (e.g. 2 for 4K -> 256px latent, covering <=512px color mips). */
  readonly coarseStartLatentMip: number;
  /** Highest color mip dimension decodable using ONLY the coarse resident tail (e.g. 512 for 4K). */
  readonly coarseMaxColorDim: number;
  /** Smallest color mip index decodable using ONLY the coarse resident tail (e.g. 3 for 512px). */
  readonly coarseMinColorMip: number;
  /** Contiguous file byte range covering all coarse tail latent mips [coarseStartLatentMip .. last]. */
  readonly coarseTailRange: NtcByteRange;
  /** Contiguous file byte range covering high-res latent mips [0 .. coarseStartLatentMip-1], if present. */
  readonly highResRange: NtcByteRange | undefined;
}

export interface ParsedNtcTextureSet extends ParsedNtcHeader {
  readonly latentMips: readonly NtcLatentMipData[];
  readonly sourceByteLength: number;
}

interface RawNtcView {
  readonly offset: number;
  readonly storedSize: number;
  readonly compression?: string;
}

interface RawNtcMlpLayer {
  readonly inputChannels: number;
  readonly outputChannels: number;
  readonly weightView: number;
  readonly scaleView?: number;
  readonly biasView: number;
  readonly weightType: string;
  readonly scaleType?: string;
  readonly biasType: string;
}

interface RawNtcMlp {
  readonly layers: readonly RawNtcMlpLayer[];
  readonly activation?: string;
  readonly weightLayout?: string;
}

interface RawNtcTexture {
  readonly name: string;
  readonly firstChannel: number;
  readonly numChannels: number;
  readonly rgbColorSpace?: string;
  readonly alphaColorSpace?: string;
}

interface RawNtcChannel {
  readonly colorSpace?: string;
}

interface RawNtcLatentMip {
  readonly width: number;
  readonly height: number;
  readonly layerViews: readonly number[];
}

interface RawNtcColorMip {
  readonly width?: number;
  readonly height?: number;
  readonly latentMip?: number;
  readonly positionLod?: number;
  readonly positionScale?: number;
}

interface RawNtcDocument {
  readonly schemaVersion: number;
  readonly width: number;
  readonly height: number;
  readonly numChannels: number;
  readonly numColorMips: number;
  readonly latentShape?: { readonly numFeatures: number };
  readonly mlpVersions?: readonly RawNtcMlp[];
  readonly textures?: readonly RawNtcTexture[];
  readonly channels?: readonly RawNtcChannel[];
  readonly latents?: readonly RawNtcLatentMip[];
  readonly colorMips?: readonly RawNtcColorMip[];
  readonly views?: readonly RawNtcView[];
}

function parseColorSpace(raw: string | undefined): number {
  if (raw === 'sRGB') {
    return NTC_COLOR_SPACE_SRGB;
  }
  if (raw === 'HLG') {
    return NTC_COLOR_SPACE_HLG;
  }
  return NTC_COLOR_SPACE_LINEAR;
}

function readU64Safe(view: DataView, byteOffset: number): number {
  const lo = view.getUint32(byteOffset, true);
  const hi = view.getUint32(byteOffset + 4, true);
  const value = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`NTC 64-bit integer overflow at offset ${byteOffset}.`);
  }
  return value;
}

function resolveViewRange(
  binaryChunkOffset: number,
  totalFileBytes: number,
  views: readonly RawNtcView[],
  viewIndex: number,
  expectedMinBytes: number
): NtcByteRange {
  const v = views[viewIndex];
  if (v === undefined) {
    throw new Error(`NTC buffer view ${viewIndex} out of bounds.`);
  }
  if (v.compression !== undefined && v.compression !== 'None') {
    throw new Error(`NTC buffer view ${viewIndex} uses unsupported compression '${v.compression}'.`);
  }
  if (v.storedSize < expectedMinBytes) {
    throw new Error(`NTC buffer view ${viewIndex} size ${v.storedSize} < expected ${expectedMinBytes}.`);
  }
  const startByte = binaryChunkOffset + v.offset;
  const endByteExclusive = startByte + v.storedSize;
  if (startByte < binaryChunkOffset || endByteExclusive > totalFileBytes) {
    throw new Error(
      `NTC buffer view ${viewIndex} range [${startByte}, ${endByteExclusive}) exceeds file size ${totalFileBytes}.`
    );
  }
  return { startByte, endByteExclusive };
}

function sliceRange(
  bytes: Uint8Array,
  bufferStartByte: number,
  range: NtcByteRange,
  label: string
): Uint8Array {
  const relStart = range.startByte - bufferStartByte;
  const relEnd = range.endByteExclusive - bufferStartByte;
  if (relStart < 0 || relEnd > bytes.byteLength) {
    throw new Error(
      `NTC ${label} range [${range.startByte}, ${range.endByteExclusive}) outside fetched buffer [${bufferStartByte}, ${bufferStartByte + bytes.byteLength}).`
    );
  }
  return bytes.subarray(relStart, relEnd);
}

function unpackBgra4ToRgba8(src: Uint8Array, pixelCount: number): Uint8Array {
  const dst = new Uint8Array(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    const lo = src[i * 2]!;
    const hi = src[i * 2 + 1]!;
    // DXGI_FORMAT_B4G4R4A4_UNORM little-endian nibbles: bits 0..3=B, 4..7=G, 8..11=R, 12..15=A.
    // NVIDIA Inference.hlsli unswizzles .bgra so feature 0..3 map directly to nibbles 0..3.
    // Multiplying 4-bit nibble by 17 maps [0..15] -> [0..255] with exact 17/255 === 1/15 equality.
    const o = i * 4;
    dst[o] = (lo & 0x0f) * 17;
    dst[o + 1] = (lo >>> 4) * 17;
    dst[o + 2] = (hi & 0x0f) * 17;
    dst[o + 3] = (hi >>> 4) * 17;
  }
  return dst;
}

function parseNtcContainerPrefix(bytes: Uint8Array): {
  readonly doc: RawNtcDocument;
  readonly binaryOffset: number;
  readonly totalFileBytes: number;
} {
  if (bytes.byteLength < 40) {
    throw new Error(`NTC binary too small (${bytes.byteLength} bytes).`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sig = dv.getUint32(0, true);
  const version = dv.getUint32(4, true);
  if (sig !== NTC_FILE_SIGNATURE) {
    throw new Error(`Invalid NTC signature 0x${sig.toString(16)} (expected NTEX).`);
  }
  if (version !== NTC_FILE_VERSION) {
    throw new Error(`Unsupported NTC container version 0x${version.toString(16)}.`);
  }

  const jsonOffset = readU64Safe(dv, 8);
  const jsonSize = readU64Safe(dv, 16);
  const binaryOffset = readU64Safe(dv, 24);
  const binarySize = readU64Safe(dv, 32);
  const totalFileBytes = binaryOffset + binarySize;
  if (jsonOffset + jsonSize > bytes.byteLength) {
    throw new Error(
      `NTC JSON chunk [${jsonOffset}, ${jsonOffset + jsonSize}) exceeds prefix buffer (${bytes.byteLength} bytes).`
    );
  }

  // NVIDIA pads the JSON chunk with trailing NUL bytes to align the binary chunk.
  let jsonEnd = jsonOffset + jsonSize;
  while (jsonEnd > jsonOffset && bytes[jsonEnd - 1] === 0) {
    jsonEnd--;
  }
  const doc = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(jsonOffset, jsonEnd))
  ) as RawNtcDocument;

  if (doc.schemaVersion !== 3) {
    throw new Error(`Unsupported NTC JSON schemaVersion ${doc.schemaVersion} (expected 3).`);
  }
  if (!doc.views || !doc.mlpVersions || !doc.latents || !doc.colorMips) {
    throw new Error('NTC JSON missing required sections (views/mlpVersions/latents/colorMips).');
  }
  return { doc, binaryOffset, totalFileBytes };
}

/**
 * Inspect the minimum prefix byte count needed to cover FileHeader + JSON + all INT8 MLP weights.
 * Returns `neededBytes` if `prefixBuffer` is too small for `parseNtcHeaderAndWeights`.
 */
export function getNtcHeaderAndWeightsEndByte(prefixBuffer: ArrayBuffer | Uint8Array): number {
  const bytes = prefixBuffer instanceof Uint8Array ? prefixBuffer : new Uint8Array(prefixBuffer);
  const { doc, binaryOffset, totalFileBytes } = parseNtcContainerPrefix(bytes);
  const int8Mlp = doc.mlpVersions!.find(
    (m) => m.layers.length === NTC_MLP_LAYERS && m.layers[0]?.weightType === 'Int8'
  );
  if (int8Mlp === undefined) {
    throw new Error('NTC file does not contain a 4-layer GenericInt8 MLP.');
  }
  let maxEnd = binaryOffset;
  for (const layer of int8Mlp.layers) {
    const rW = resolveViewRange(binaryOffset, totalFileBytes, doc.views!, layer.weightView, 0);
    if (rW.endByteExclusive > maxEnd) {
      maxEnd = rW.endByteExclusive;
    }
    if (layer.scaleView !== undefined) {
      const rS = resolveViewRange(binaryOffset, totalFileBytes, doc.views!, layer.scaleView, 0);
      if (rS.endByteExclusive > maxEnd) {
        maxEnd = rS.endByteExclusive;
      }
    }
    const rB = resolveViewRange(binaryOffset, totalFileBytes, doc.views!, layer.biasView, 0);
    if (rB.endByteExclusive > maxEnd) {
      maxEnd = rB.endByteExclusive;
    }
  }
  return maxEnd;
}

/**
 * Parse the NTC header, JSON metadata, byte-range streaming plan, and INT8 MLP weights from only
 * the first ~16-24 KiB prefix of an `.ntc` file (no latent downloads required).
 */
export function parseNtcHeaderAndWeights(prefixBuffer: ArrayBuffer | Uint8Array): ParsedNtcHeader {
  const bytes = prefixBuffer instanceof Uint8Array ? prefixBuffer : new Uint8Array(prefixBuffer);
  const { doc, binaryOffset, totalFileBytes } = parseNtcContainerPrefix(bytes);
  const views = doc.views!;

  const int8Mlp = doc.mlpVersions!.find(
    (m) => m.layers.length === NTC_MLP_LAYERS && m.layers[0]?.weightType === 'Int8'
  );
  if (int8Mlp === undefined) {
    throw new Error('NTC file does not contain a 4-layer GenericInt8 MLP.');
  }
  if (int8Mlp.activation !== undefined && int8Mlp.activation !== 'HGELUClamp') {
    throw new Error(`Unsupported NTC activation '${int8Mlp.activation}'.`);
  }
  if (int8Mlp.weightLayout !== undefined && int8Mlp.weightLayout !== 'RowMajor') {
    throw new Error(`Unsupported NTC weight layout '${int8Mlp.weightLayout}'.`);
  }

  // Pack row-major INT8 weights + scales + biases (for compute shader) AND 4-col interleaved
  // rgba32uint texels (for zero-storage-buffer fragment shader).
  const rawBuffer = new ArrayBuffer(NTC_INT8_MLP_BYTES);
  const rawBytes = new Uint8Array(rawBuffer);
  const rawWords = new Uint32Array(rawBuffer);
  const rawFloats = new Float32Array(rawBuffer);
  const rawInts = new Int32Array(rawBuffer);

  const interleavedTexels = new Uint32Array(NTC_WEIGHT_TEXELS_PER_MATERIAL * 4);
  const weightWordOffsets: [number, number, number, number] = [0, 0, 0, 0];
  const scaleWordOffsets: [number, number, number, number] = [0, 0, 0, 0];
  const biasWordOffsets: [number, number, number, number] = [0, 0, 0, 0];

  let rawCursorBytes = 0;
  let texelCursor = 0;
  let headerAndWeightsEndByte = binaryOffset;

  for (let layerIdx = 0; layerIdx < NTC_MLP_LAYERS; layerIdx++) {
    const layer = int8Mlp.layers[layerIdx]!;
    const [expectedIn, expectedOut] = NTC_LAYER_DIMS[layerIdx]!;
    if (layer.inputChannels > expectedIn || layer.outputChannels > expectedOut) {
      throw new Error(
        `NTC layer ${layerIdx} dims (${layer.inputChannels}x${layer.outputChannels}) exceed (${expectedIn}x${expectedOut}).`
      );
    }

    const wOffsetBytes = rawCursorBytes;
    const wSizeBytes = expectedIn * expectedOut;
    const sOffsetBytes = wOffsetBytes + wSizeBytes;
    const sSizeBytes = expectedOut * 4;
    const bOffsetBytes = sOffsetBytes + sSizeBytes;
    const bSizeBytes = expectedOut * 4;
    rawCursorBytes = bOffsetBytes + bSizeBytes;

    weightWordOffsets[layerIdx] = wOffsetBytes >>> 2;
    scaleWordOffsets[layerIdx] = sOffsetBytes >>> 2;
    biasWordOffsets[layerIdx] = bOffsetBytes >>> 2;

    const wRange = resolveViewRange(
      binaryOffset,
      totalFileBytes,
      views,
      layer.weightView,
      layer.inputChannels * layer.outputChannels
    );
    headerAndWeightsEndByte = Math.max(headerAndWeightsEndByte, wRange.endByteExclusive);
    const srcW = sliceRange(bytes, 0, wRange, `layer${layerIdx}.weight`);
    for (let outCh = 0; outCh < layer.outputChannels; outCh++) {
      const dstOff = wOffsetBytes + outCh * expectedIn;
      const srcOff = outCh * layer.inputChannels;
      rawBytes.set(srcW.subarray(srcOff, srcOff + layer.inputChannels), dstOff);
    }

    const scaleWordBase = sOffsetBytes >>> 2;
    if (layer.scaleView !== undefined) {
      const sRange = resolveViewRange(
        binaryOffset,
        totalFileBytes,
        views,
        layer.scaleView,
        layer.outputChannels * 4
      );
      headerAndWeightsEndByte = Math.max(headerAndWeightsEndByte, sRange.endByteExclusive);
      const srcS = sliceRange(bytes, 0, sRange, `layer${layerIdx}.scale`);
      const sDv = new DataView(srcS.buffer, srcS.byteOffset, srcS.byteLength);
      for (let i = 0; i < layer.outputChannels; i++) {
        rawFloats[scaleWordBase + i] = sDv.getFloat32(i * 4, true);
      }
      for (let i = layer.outputChannels; i < expectedOut; i++) {
        rawFloats[scaleWordBase + i] = 1.0;
      }
    } else {
      for (let i = 0; i < expectedOut; i++) {
        rawFloats[scaleWordBase + i] = 1.0;
      }
    }

    const biasWordBase = bOffsetBytes >>> 2;
    const bRange = resolveViewRange(
      binaryOffset,
      totalFileBytes,
      views,
      layer.biasView,
      layer.outputChannels * 4
    );
    headerAndWeightsEndByte = Math.max(headerAndWeightsEndByte, bRange.endByteExclusive);
    const srcB = sliceRange(bytes, 0, bRange, `layer${layerIdx}.bias`);
    const bDv = new DataView(srcB.buffer, srcB.byteOffset, srcB.byteLength);
    for (let i = 0; i < layer.outputChannels; i++) {
      rawInts[biasWordBase + i] = bDv.getInt32(i * 4, true);
    }

    // Build interleaved rgba32uint texels for this layer:
    // [OUT/4 bias vec4u] [OUT/4 scale vec4u] [(OUT/4)*(IN/4) interleaved weight vec4u]
    const out4 = expectedOut >>> 2;
    const in4 = expectedIn >>> 2;
    for (let g = 0; g < out4; g++) {
      const t = texelCursor * 4;
      const b0 = biasWordBase + g * 4;
      interleavedTexels[t] = rawWords[b0]!;
      interleavedTexels[t + 1] = rawWords[b0 + 1]!;
      interleavedTexels[t + 2] = rawWords[b0 + 2]!;
      interleavedTexels[t + 3] = rawWords[b0 + 3]!;
      texelCursor++;
    }
    for (let g = 0; g < out4; g++) {
      const t = texelCursor * 4;
      const s0 = scaleWordBase + g * 4;
      interleavedTexels[t] = rawWords[s0]!;
      interleavedTexels[t + 1] = rawWords[s0 + 1]!;
      interleavedTexels[t + 2] = rawWords[s0 + 2]!;
      interleavedTexels[t + 3] = rawWords[s0 + 3]!;
      texelCursor++;
    }
    const weightWordBase = wOffsetBytes >>> 2;
    for (let g = 0; g < out4; g++) {
      const col0 = g * 4;
      for (let r4 = 0; r4 < in4; r4++) {
        const t = texelCursor * 4;
        interleavedTexels[t] = rawWords[weightWordBase + (col0 + 0) * in4 + r4]!;
        interleavedTexels[t + 1] = rawWords[weightWordBase + (col0 + 1) * in4 + r4]!;
        interleavedTexels[t + 2] = rawWords[weightWordBase + (col0 + 2) * in4 + r4]!;
        interleavedTexels[t + 3] = rawWords[weightWordBase + (col0 + 3) * in4 + r4]!;
        texelCursor++;
      }
    }
  }

  const numFeatures = doc.latentShape?.numFeatures ?? NTC_MLP_FEATURES;
  const numLatentLayers = Math.ceil(numFeatures / NTC_FEATURES_PER_LAYER);
  if (numLatentLayers < 1 || numLatentLayers > NTC_MLP_FEATURES / NTC_FEATURES_PER_LAYER) {
    throw new Error(`Unsupported NTC latent feature count ${numFeatures}.`);
  }

  const latentMipLayouts: NtcLatentMipLayout[] = [];
  for (let m = 0; m < doc.latents!.length; m++) {
    const lm = doc.latents![m]!;
    if (lm.layerViews.length !== numLatentLayers) {
      throw new Error(
        `NTC latent mip ${m} has ${lm.layerViews.length} layers (expected ${numLatentLayers}).`
      );
    }
    const pixelCount = lm.width * lm.height;
    const layerRanges: NtcByteRange[] = [];
    for (let l = 0; l < numLatentLayers; l++) {
      layerRanges.push(
        resolveViewRange(binaryOffset, totalFileBytes, views, lm.layerViews[l]!, pixelCount * 2)
      );
    }
    latentMipLayouts.push({ width: lm.width, height: lm.height, layerRanges });
  }

  const colorMips: NtcColorMipMeta[] = [];
  for (let m = 0; m < doc.colorMips!.length; m++) {
    const cm = doc.colorMips![m]!;
    if (cm.latentMip === undefined || cm.positionLod === undefined || cm.positionScale === undefined) {
      throw new Error(`NTC colorMip ${m} missing latentMip/positionLod/positionScale.`);
    }
    colorMips.push({
      width: cm.width ?? Math.max(doc.width >> m, 1),
      height: cm.height ?? Math.max(doc.height >> m, 1),
      latentMip: cm.latentMip,
      positionLod: cm.positionLod,
      positionScale: cm.positionScale,
    });
  }

  // Compute the two-tier progressive streaming plan:
  // Any colorMip referencing latentMip >= 2 (e.g. <= 512px for 4K) lives in the ~512 KiB coarse tail,
  // while latentMips 0..1 (~7.5 MiB) are deferred until camera demand reaches >= 1024px.
  const firstCoarseColorIdx = colorMips.findIndex((cm) => cm.latentMip > 0);
  const coarseStartLatentMip =
    firstCoarseColorIdx >= 0 && latentMipLayouts.length >= 4 ? colorMips[firstCoarseColorIdx]!.latentMip : 0;
  const coarseMinColorMip = coarseStartLatentMip > 0 ? firstCoarseColorIdx : 0;
  const coarseMaxColorDim = colorMips[coarseMinColorMip]?.width ?? doc.width;

  const spanForLatentRange = (fromMip: number, toMipInclusive: number): NtcByteRange => {
    let startByte = Number.POSITIVE_INFINITY;
    let endByteExclusive = 0;
    for (let m = fromMip; m <= toMipInclusive; m++) {
      const lm = latentMipLayouts[m]!;
      for (const r of lm.layerRanges) {
        if (r.startByte < startByte) {
          startByte = r.startByte;
        }
        if (r.endByteExclusive > endByteExclusive) {
          endByteExclusive = r.endByteExclusive;
        }
      }
    }
    return { startByte, endByteExclusive };
  };

  const coarseTailRange = spanForLatentRange(coarseStartLatentMip, latentMipLayouts.length - 1);
  const highResRange = coarseStartLatentMip > 0 ? spanForLatentRange(0, coarseStartLatentMip - 1) : undefined;

  const textures: NtcTextureChannelDesc[] = (doc.textures ?? []).map((t) => ({
    name: t.name,
    firstChannel: t.firstChannel,
    numChannels: t.numChannels,
    rgbColorSpace: parseColorSpace(t.rgbColorSpace),
    alphaColorSpace: parseColorSpace(t.alphaColorSpace),
  }));

  let validChannelMask = 0;
  for (const t of textures) {
    validChannelMask |= (((1 << t.numChannels) - 1) << t.firstChannel) >>> 0;
  }

  let channelColorSpacesPacked = 0;
  const channelList = doc.channels ?? [];
  for (let ch = 0; ch < Math.min(channelList.length, NTC_MAX_CHANNELS); ch++) {
    const cs = parseColorSpace(channelList[ch]?.colorSpace);
    channelColorSpacesPacked = (channelColorSpacesPacked | ((cs & 3) << (ch * 2))) >>> 0;
  }

  return {
    width: doc.width,
    height: doc.height,
    numChannels: doc.numChannels,
    numColorMips: doc.numColorMips,
    numFeatures,
    numLatentLayers,
    latentWidth: latentMipLayouts[0]?.width ?? 0,
    latentHeight: latentMipLayouts[0]?.height ?? 0,
    colorMips,
    latentMipLayouts,
    textures,
    channelColorSpacesPacked,
    validChannelMask,
    rawInt8WeightWords: rawWords,
    rawLayerWordOffsets: {
      weightWords: weightWordOffsets,
      scaleWords: scaleWordOffsets,
      biasWords: biasWordOffsets,
    },
    interleavedWeightTexels: interleavedTexels,
    headerAndWeightsEndByte,
    totalFileBytes,
    coarseStartLatentMip,
    coarseMaxColorDim,
    coarseMinColorMip,
    coarseTailRange,
    highResRange,
  };
}

/**
 * Unpack a subset of latent mips [fromLatentMip .. toLatentMipInclusive] from a fetched HTTP Range slice.
 */
export function unpackNtcLatentRange(
  header: ParsedNtcHeader,
  rangeBytes: ArrayBuffer | Uint8Array,
  rangeStartByte: number,
  fromLatentMip: number,
  toLatentMipInclusive: number
): NtcLatentMipData[] {
  const bytes = rangeBytes instanceof Uint8Array ? rangeBytes : new Uint8Array(rangeBytes);
  const result: NtcLatentMipData[] = [];
  for (let m = fromLatentMip; m <= toLatentMipInclusive; m++) {
    const layout = header.latentMipLayouts[m];
    if (layout === undefined) {
      throw new Error(`NTC latent mip ${m} out of bounds.`);
    }
    const pixelCount = layout.width * layout.height;
    const layersRgba8: Uint8Array[] = [];
    for (let l = 0; l < layout.layerRanges.length; l++) {
      const bgra4 = sliceRange(bytes, rangeStartByte, layout.layerRanges[l]!, `latent[${m}][${l}]`);
      layersRgba8.push(unpackBgra4ToRgba8(bgra4, pixelCount));
    }
    result.push({ width: layout.width, height: layout.height, layersRgba8 });
  }
  return result;
}

/**
 * Parse a complete NVIDIA RTXNTC (.ntc) binary container into GPU-ready INT8 MLP weights and RGBA8-unpacked latent pyramids.
 */
export function parseNtcBinary(buffer: ArrayBuffer | Uint8Array): ParsedNtcTextureSet {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const header = parseNtcHeaderAndWeights(bytes);
  const latentMips = unpackNtcLatentRange(header, bytes, 0, 0, header.latentMipLayouts.length - 1);
  return {
    ...header,
    latentMips,
    sourceByteLength: bytes.byteLength,
  };
}

const NTC_PATCH_MAGIC = 0x5043544e; // 'NTCP'

/**
 * Compute the exact wrapped latent texel rect needed to bilinearly sample all 136x136 pixels
 * (128x128 logic + 4px wrapped border) of SVT tile (tx, ty) at color resolution (wC, hC).
 */
export function computeNtcLatentPatchBounds(
  wC: number,
  hC: number,
  wL: number,
  hL: number,
  tx: number,
  ty: number
): NtcLatentPatchBounds {
  const scaleX = wL / wC;
  const scaleY = hL / hC;
  const ox = Math.floor((tx * 128 - 3.5) * scaleX - 0.5);
  const ex = Math.floor((tx * 128 + 131.5) * scaleX - 0.5) + 1;
  const oy = Math.floor((ty * 128 - 3.5) * scaleY - 0.5);
  const ey = Math.floor((ty * 128 + 131.5) * scaleY - 0.5) + 1;
  return {
    ox,
    oy,
    pw: Math.min(wL, ex - ox + 1),
    ph: Math.min(hL, ey - oy + 1),
  };
}

/**
 * Unpack a compact 'NTCP' local SVT latent tile packet (~9.5 KB at 4K) into RGBA8 patch planes
 * for latentMip[0] and latentMip[1].
 */
export function parseNtcTilePatchPacket(buffer: ArrayBuffer | Uint8Array): ParsedNtcTilePatch {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 32) {
    throw new Error(`NTC tile patch packet too small (${bytes.byteLength} bytes).`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== NTC_PATCH_MAGIC) {
    throw new Error(`Invalid NTC tile patch magic 0x${magic.toString(16)} (expected NTCP).`);
  }
  const numLayers = dv.getUint16(4, true);
  const latentMip0 = dv.getUint16(6, true);
  const ox0 = dv.getInt32(8, true);
  const oy0 = dv.getInt32(12, true);
  const pw0 = dv.getUint16(16, true);
  const ph0 = dv.getUint16(18, true);
  const ox1 = dv.getInt32(20, true);
  const oy1 = dv.getInt32(24, true);
  const pw1 = dv.getUint16(28, true);
  const ph1 = dv.getUint16(30, true);

  const px0 = pw0 * ph0;
  const px1 = pw1 * ph1;
  const bytes0 = px0 * 2;
  const bytes1 = px1 * 2;
  const needed = 32 + numLayers * (bytes0 + bytes1);
  if (numLayers < 1 || numLayers > 4 || pw0 === 0 || ph0 === 0 || pw1 === 0 || ph1 === 0) {
    throw new Error(`Invalid NTC tile patch header (${numLayers} layers, ${pw0}x${ph0}, ${pw1}x${ph1}).`);
  }
  if (bytes.byteLength < needed) {
    throw new Error(`Truncated NTC tile patch (${bytes.byteLength} < ${needed} bytes).`);
  }

  let cursor = 32;
  const layers0Rgba8: Uint8Array[] = [];
  for (let l = 0; l < numLayers; l++) {
    layers0Rgba8.push(unpackBgra4ToRgba8(bytes.subarray(cursor, cursor + bytes0), px0));
    cursor += bytes0;
  }
  const layers1Rgba8: Uint8Array[] = [];
  for (let l = 0; l < numLayers; l++) {
    layers1Rgba8.push(unpackBgra4ToRgba8(bytes.subarray(cursor, cursor + bytes1), px1));
    cursor += bytes1;
  }

  return {
    numLayers,
    latentMip0,
    ox0,
    oy0,
    pw0,
    ph0,
    ox1,
    oy1,
    pw1,
    ph1,
    layers0Rgba8,
    layers1Rgba8,
  };
}

function packI8x4(a: number, b: number, c: number, d: number): number {
  return ((a & 0xff) | ((b & 0xff) << 8) | ((c & 0xff) << 16) | ((d & 0xff) << 24)) >>> 0;
}

function dot4I8PackedCpu(a: number, b: number): number {
  let sum = 0;
  for (let k = 0; k < 4; k++) {
    let va = (a >>> (k * 8)) & 0xff;
    let vb = (b >>> (k * 8)) & 0xff;
    if (va >= 128) {
      va -= 256;
    }
    if (vb >= 128) {
      vb -= 256;
    }
    sum += va * vb;
  }
  return sum;
}

function sampleLatentBilinearCpu(
  mip: NtcLatentMipData,
  layerIndex: number,
  u: number,
  v: number
): [number, number, number, number] {
  const data = mip.layersRgba8[layerIndex]!;
  const w = mip.width;
  const h = mip.height;
  const x = u * w - 0.5;
  const y = v * h - 0.5;
  const x0Raw = Math.floor(x);
  const y0Raw = Math.floor(y);
  const fx = x - x0Raw;
  const fy = y - y0Raw;
  const x0 = ((x0Raw % w) + w) % w;
  const y0 = ((y0Raw % h) + h) % h;
  const x1 = (x0 + 1) % w;
  const y1 = (y0 + 1) % h;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  const i00 = (y0 * w + x0) * 4;
  const i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4;
  const i11 = (y1 * w + x1) * 4;
  const inv255 = 1 / 255;
  return [
    (data[i00]! * w00 + data[i10]! * w10 + data[i01]! * w01 + data[i11]! * w11) * inv255,
    (data[i00 + 1]! * w00 + data[i10 + 1]! * w10 + data[i01 + 1]! * w01 + data[i11 + 1]! * w11) * inv255,
    (data[i00 + 2]! * w00 + data[i10 + 2]! * w10 + data[i01 + 2]! * w01 + data[i11 + 2]! * w11) * inv255,
    (data[i00 + 3]! * w00 + data[i10 + 3]! * w10 + data[i01 + 3]! * w01 + data[i11 + 3]! * w11) * inv255,
  ];
}

function frac(x: number): number {
  return x - Math.floor(x);
}

function roundEven(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) {
    return f + 1;
  }
  if (diff < 0.5) {
    return f;
  }
  return (f & 1) === 0 ? f : f + 1;
}

/**
 * Exact CPU reference implementation of NVIDIA RTXNTC INT8 DP4a inference (`Inference.hlsli`),
 * used by unit tests to verify bit-exact parity against NVIDIA's D3D12 `ntc-cli -D` output.
 */
export function evaluateNtcTexelCpu(
  parsed: ParsedNtcTextureSet,
  mipLevel: number,
  texelX: number,
  texelY: number
): Float32Array {
  const cm = parsed.colorMips[mipLevel];
  if (cm === undefined) {
    throw new Error(`Invalid NTC mipLevel ${mipLevel}.`);
  }
  const u = (texelX + 0.5) / cm.width;
  const v = (texelY + 0.5) / cm.height;

  const inputs = new Uint32Array(NTC_MLP_INPUT_CHANNELS / 4);
  const maxLayers = NTC_MLP_FEATURES / NTC_FEATURES_PER_LAYER;
  for (let grid = 0; grid < 2; grid++) {
    const latentMip = parsed.latentMips[cm.latentMip + grid]!;
    const baseWord = (grid * NTC_MLP_FEATURES) / 4;
    for (let l = 0; l < maxLayers; l++) {
      if (l < parsed.numLatentLayers) {
        const s = sampleLatentBilinearCpu(latentMip, l, u, v);
        inputs[baseWord + l] = packI8x4(
          Math.floor(s[0] * 255 - 128),
          Math.floor(s[1] * 255 - 128),
          Math.floor(s[2] * 255 - 128),
          Math.floor(s[3] * 255 - 128)
        );
      } else {
        inputs[baseWord + l] = 0;
      }
    }
  }

  let idx = (NTC_MLP_FEATURES * 2) / 4;
  let px = texelX * cm.positionScale;
  let py = texelY * cm.positionScale;
  for (let wave = 0; wave < NTC_MLP_POS_ENC_WAVES; wave++) {
    const e0 = frac(px) * 2 - 1;
    const e1 = frac(py) * 2 - 1;
    const e2 = frac(px + 0.25) * 2 - 1;
    const e3 = frac(py + 0.25) * 2 - 1;
    inputs[idx++] = packI8x4(
      Math.trunc(e0 * 127.5),
      Math.trunc(e1 * 127.5),
      Math.trunc(e2 * 127.5),
      Math.trunc(e3 * 127.5)
    );
    px *= 2;
    py *= 2;
  }
  const iLod = Math.trunc(cm.positionLod * 127.5);
  inputs[idx] = packI8x4(iLod, iLod, 0, 0);

  const words = parsed.rawInt8WeightWords;
  const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
  const ints = new Int32Array(words.buffer, words.byteOffset, words.length);

  let curIn = inputs;
  const outputs = new Float32Array(NTC_MLP_OUTPUT_CHANNELS);

  for (let layerIdx = 0; layerIdx < NTC_MLP_LAYERS; layerIdx++) {
    const [inCh, outCh] = NTC_LAYER_DIMS[layerIdx]!;
    const in4 = inCh >>> 2;
    const wBase = parsed.rawLayerWordOffsets.weightWords[layerIdx]!;
    const sBase = parsed.rawLayerWordOffsets.scaleWords[layerIdx]!;
    const bBase = parsed.rawLayerWordOffsets.biasWords[layerIdx]!;
    const isOutput = layerIdx === NTC_MLP_LAYERS - 1;
    const nextIn = isOutput ? undefined : new Uint32Array(outCh >>> 2);

    for (let col = 0; col < outCh; col += 4) {
      let a0 = ints[bBase + col]!;
      let a1 = ints[bBase + col + 1]!;
      let a2 = ints[bBase + col + 2]!;
      let a3 = ints[bBase + col + 3]!;
      for (let r4 = 0; r4 < in4; r4++) {
        const inp = curIn[r4]!;
        a0 += dot4I8PackedCpu(inp, words[wBase + (col + 0) * in4 + r4]!);
        a1 += dot4I8PackedCpu(inp, words[wBase + (col + 1) * in4 + r4]!);
        a2 += dot4I8PackedCpu(inp, words[wBase + (col + 2) * in4 + r4]!);
        a3 += dot4I8PackedCpu(inp, words[wBase + (col + 3) * in4 + r4]!);
      }
      const r0 = a0 * floats[sBase + col]!;
      const r1 = a1 * floats[sBase + col + 1]!;
      const r2 = a2 * floats[sBase + col + 2]!;
      const r3 = a3 * floats[sBase + col + 3]!;
      if (isOutput) {
        outputs[col] = r0;
        outputs[col + 1] = r1;
        outputs[col + 2] = r2;
        outputs[col + 3] = r3;
      } else {
        const h = (x: number): number => {
          const y = Math.min(x, 3.0) * Math.min(Math.max(Math.fround(x * 0.333333 + 0.5), 0.0), 1.0);
          return roundEven(y * 80.0) - 113;
        };
        nextIn![col >>> 2] = packI8x4(h(r0), h(r1), h(r2), h(r3));
      }
    }
    if (nextIn !== undefined) {
      curIn = nextIn;
    }
  }
  return outputs;
}
