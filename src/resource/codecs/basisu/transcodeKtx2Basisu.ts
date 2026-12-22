import type {
  DecodedTextureMipLevel,
  DecodedTexturePayload,
} from '../../../shared/textures/DecodedTexturePayload.js';
import { computeTextureMipLayout, type TextureGpuFormat } from '../../../shared/textures/TextureFormat.js';
import basisFactory, { type BasisModule } from './basis_transcoder.mjs';

export interface DeviceTextureCompressionCaps {
  readonly bc: boolean;
  readonly astc: boolean;
  readonly etc2: boolean;
}

export type TextureChannelUsage = 'color' | 'linear' | 'normal' | 'singleChannel' | 'hdr';

export interface BasisTranscoderInitOptions {
  readonly wasmBinary?: ArrayBuffer | Uint8Array;
  readonly wasmUrl?: string;
}

export interface TranscodeKtx2BasisuOptions extends BasisTranscoderInitOptions {
  readonly caps: DeviceTextureCompressionCaps;
  readonly usage?: TextureChannelUsage;
  /** Prefer 0.5 B/px BC1 over 1 B/px BC7 when texture is opaque LDR color and BC is available. */
  readonly preferCompactBc1?: boolean;
  readonly srgbOverride?: boolean;
  readonly signal?: AbortSignal;
}

export const BASIS_TRANSCODER_WASM_RELATIVE_ASSET = 'assets/wasm/basis_transcoder.wasm';

let basisModuleSingleton: BasisModule | undefined;
let basisModuleInitPromise: Promise<BasisModule> | undefined;

function defaultBasisWasmUrl(): string {
  return new URL('../assets/wasm/basis_transcoder.wasm', import.meta.url).href;
}

/**
 * Lazily initialize the Binomial Basis Universal WASM transcoder module.
 * Callers in browser workers resolve `../assets/wasm/basis_transcoder.wasm` automatically;
 * offline Node tests can pass `wasmBinary` directly.
 */
export async function initBasisTranscoder(options?: BasisTranscoderInitOptions): Promise<BasisModule> {
  if (basisModuleSingleton !== undefined) {
    return basisModuleSingleton;
  }
  basisModuleInitPromise ??= (async () => {
    const createBasis =
      typeof basisFactory === 'function'
        ? basisFactory
        : (basisFactory as unknown as { readonly default: typeof basisFactory }).default;
    const wasmUrl = options?.wasmUrl ?? defaultBasisWasmUrl();
    const binary = options?.wasmBinary;
    const module = await createBasis({
      ...(binary === undefined
        ? {}
        : {
            instantiateWasm: (imports, receiveInstance) => {
              const buf: ArrayBuffer =
                binary instanceof Uint8Array
                  ? (binary.buffer.slice(
                      binary.byteOffset,
                      binary.byteOffset + binary.byteLength
                    ) as ArrayBuffer)
                  : binary;
              void WebAssembly.instantiate(buf, imports).then((result) => {
                receiveInstance(result.instance);
              });
              return {};
            },
          }),
      locateFile: (file: string) => (file.endsWith('.wasm') ? wasmUrl : file),
    });
    module.initializeBasis();
    basisModuleSingleton = module;
    return module;
  })();
  try {
    return await basisModuleInitPromise;
  } catch (error) {
    basisModuleInitPromise = undefined;
    throw error;
  }
}

interface TargetFormatSelection {
  readonly basisFormat: number;
  readonly gpuFormat: TextureGpuFormat;
}

/**
 * Select the optimal WebGPU texture format for a BasisU KTX2 payload given device capabilities
 * (Desktop BC1/BC4/BC5/BC6H/BC7, Mobile/Apple Silicon ASTC, ETC2/EAC, or RGBA8/RGBA16F fallback).
 */
export function selectBasisTranscodeTarget(
  module: BasisModule,
  caps: DeviceTextureCompressionCaps,
  params: {
    readonly isHdr: boolean;
    readonly isSrgb: boolean;
    readonly hasAlpha: boolean;
    readonly usage: TextureChannelUsage;
    readonly preferCompactBc1: boolean;
  }
): TargetFormatSelection {
  const fmt = module.transcoder_texture_format;

  if (params.isHdr || params.usage === 'hdr') {
    if (caps.bc) {
      return { basisFormat: fmt.cTFBC6H.value, gpuFormat: 'bc6h-rgb-ufloat' };
    }
    if (caps.astc) {
      return { basisFormat: fmt.cTFASTC_HDR_4x4_RGBA.value, gpuFormat: 'astc-4x4-unorm' };
    }
    return { basisFormat: fmt.cTFRGBA_HALF.value, gpuFormat: 'rgba16float' };
  }

  if (params.usage === 'normal' && params.hasAlpha) {
    // Basis Universal cTFBC5_RG / cTFETC2_EAC_RG11 extract (R, A) from 2-channel RRRG normal maps
    // (`-separate_rg_to_color_alpha`). Standard 3-channel RGB normal maps (`hasAlpha === false`)
    // carry A=255 and must transcode to linear BC7/ASTC/ETC2/RGBA8 to preserve the G channel.
    if (caps.bc) {
      return { basisFormat: fmt.cTFBC5_RG.value, gpuFormat: 'bc5-rg-unorm' };
    }
    if (caps.etc2) {
      return { basisFormat: fmt.cTFETC2_EAC_RG11.value, gpuFormat: 'eac-rg11unorm' };
    }
    if (caps.astc) {
      return { basisFormat: fmt.cTFASTC_4x4_RGBA.value, gpuFormat: 'astc-4x4-unorm' };
    }
    return { basisFormat: fmt.cTFRGBA32.value, gpuFormat: 'rgba8unorm' };
  }

  if (params.usage === 'singleChannel') {
    if (caps.bc) {
      return { basisFormat: fmt.cTFBC4_R.value, gpuFormat: 'bc4-r-unorm' };
    }
    if (caps.etc2) {
      return { basisFormat: fmt.cTFETC2_EAC_R11.value, gpuFormat: 'eac-r11unorm' };
    }
    if (caps.astc) {
      return { basisFormat: fmt.cTFASTC_4x4_RGBA.value, gpuFormat: 'astc-4x4-unorm' };
    }
    return { basisFormat: fmt.cTFRGBA32.value, gpuFormat: 'rgba8unorm' };
  }

  const srgb = params.isSrgb && params.usage === 'color';
  if (caps.bc) {
    if (params.preferCompactBc1 && !params.hasAlpha && params.usage === 'color') {
      return {
        basisFormat: fmt.cTFBC1_RGB.value,
        gpuFormat: srgb ? 'bc1-rgba-unorm-srgb' : 'bc1-rgba-unorm',
      };
    }
    return {
      basisFormat: fmt.cTFBC7_RGBA.value,
      gpuFormat: srgb ? 'bc7-rgba-unorm-srgb' : 'bc7-rgba-unorm',
    };
  }

  if (caps.astc) {
    return {
      basisFormat: fmt.cTFASTC_4x4_RGBA.value,
      gpuFormat: srgb ? 'astc-4x4-unorm-srgb' : 'astc-4x4-unorm',
    };
  }

  if (caps.etc2) {
    if (params.hasAlpha) {
      return {
        basisFormat: fmt.cTFETC2_RGBA.value,
        gpuFormat: srgb ? 'etc2-rgba8unorm-srgb' : 'etc2-rgba8unorm',
      };
    }
    return {
      basisFormat: fmt.cTFETC1_RGB.value,
      gpuFormat: srgb ? 'etc2-rgb8unorm-srgb' : 'etc2-rgb8unorm',
    };
  }

  return {
    basisFormat: fmt.cTFRGBA32.value,
    gpuFormat: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
  };
}

/**
 * Transcode a KTX2 Basis Universal (UASTC+Zstd, ETC1S, or UASTC HDR) buffer into a
 * GPU-ready DecodedTexturePayload matching the active device's hardware compression support.
 */
export async function transcodeKtx2Basisu(
  input: ArrayBuffer | Uint8Array,
  options: TranscodeKtx2BasisuOptions
): Promise<DecodedTexturePayload> {
  options.signal?.throwIfAborted();
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const module = await initBasisTranscoder(options);
  options.signal?.throwIfAborted();

  const ktx2 = new module.KTX2File(bytes);
  try {
    if (!ktx2.isValid()) {
      throw new TypeError('Invalid BasisU KTX2 file.');
    }
    const width = ktx2.getWidth();
    const height = ktx2.getHeight();
    const levelCount = Math.max(1, ktx2.getLevels());
    if (width === 0 || height === 0) {
      throw new RangeError(`Invalid KTX2 dimensions ${width}x${height}.`);
    }
    if (!ktx2.startTranscoding()) {
      throw new Error('BasisU KTX2 startTranscoding() failed.');
    }

    const usage = options.usage ?? 'color';
    const isHdr = ktx2.isHDR();
    const isSrgb = options.srgbOverride ?? ktx2.isSRGB();
    const hasAlpha = ktx2.getHasAlpha();
    const target = selectBasisTranscodeTarget(module, options.caps, {
      isHdr,
      isSrgb,
      hasAlpha,
      usage,
      preferCompactBc1: options.preferCompactBc1 === true,
    });

    const levels: DecodedTextureMipLevel[] = [];
    for (let m = 0; m < levelCount; m++) {
      options.signal?.throwIfAborted();
      const mw = Math.max(1, width >>> m);
      const mh = Math.max(1, height >>> m);
      const layout = computeTextureMipLayout(target.gpuFormat, mw, mh);
      const dstBytes = ktx2.getImageTranscodedSizeInBytes(m, 0, 0, target.basisFormat);
      if (dstBytes <= 0) {
        throw new Error(`BasisU returned invalid transcoded size ${dstBytes} for mip ${m}.`);
      }
      const dst = new Uint8Array(new ArrayBuffer(dstBytes));
      const ok = ktx2.transcodeImage(dst, m, 0, 0, target.basisFormat, 0, -1, -1);
      if (!ok) {
        throw new Error(`BasisU transcodeImage failed on mip ${m} (${target.gpuFormat}).`);
      }
      levels.push({
        width: mw,
        height: mh,
        bytesPerRow: layout.bytesPerRow,
        rowsPerImage: layout.rowsPerImage,
        data: dst,
      });
    }

    return {
      width,
      height,
      format: target.gpuFormat,
      levels,
      sourceKind: 'basisu',
    };
  } finally {
    ktx2.close();
    ktx2.delete();
  }
}
