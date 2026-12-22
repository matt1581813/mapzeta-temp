import type { DecodedTexturePayload } from '../../../shared/textures/DecodedTexturePayload.js';
import { ddsToDecodedTexturePayload, parseBcDds } from '../../../shared/textures/ddsReader.js';
import {
  KTX2_SUPERCOMPRESSION_ZLIB,
  KTX2_SUPERCOMPRESSION_ZSTD,
  extractRawKtx2Payload,
  isKtx2Container,
  parseKtx2Container,
} from '../../../shared/textures/ktx2Reader.js';
import {
  transcodeKtx2Basisu,
  type DeviceTextureCompressionCaps,
  type TextureChannelUsage,
} from '../../codecs/basisu/transcodeKtx2Basisu.js';
import {
  decodeBoundedWebStream,
  decodeBoundedZstd,
  maybeDecompressSupercompressed,
} from '../../codecs/zstd/boundedZstd.js';

export interface DecodeTextureBytesOptions {
  readonly caps: DeviceTextureCompressionCaps;
  readonly usage?: TextureChannelUsage;
  readonly srgbHint?: boolean;
  readonly preferCompactBc1?: boolean;
  readonly maxDecompressedBytes?: number;
  readonly basisWasmBinary?: ArrayBuffer | Uint8Array;
  readonly basisWasmUrl?: string;
  readonly signal?: AbortSignal;
}

const DDS_MAGIC = 0x20534444;

function isDdsContainer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) {
    return false;
  }
  const magic = (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
  return magic === DDS_MAGIC;
}

/**
 * Unified CPU/Worker binary texture decoder covering:
 *  - DDS (BC1 / BC4 / BC5 / BC6H / BC7) and Zstd/Gzip-supercompressed DDS (`.dds.zst`)
 *  - KTX2 Direct GPU formats (BC1-7, ASTC, ETC2, EAC, RGBA8, RG11B10, RGBA16F) with None/Zstd/Zlib supercompression
 *  - KTX2 Basis Universal (UASTC+Zstd, ETC1S, UASTC HDR) transcoded to the active device's native compression
 */
export async function decodeTextureBytes(
  input: ArrayBuffer | Uint8Array<ArrayBuffer>,
  options: DecodeTextureBytesOptions
): Promise<DecodedTexturePayload> {
  options.signal?.throwIfAborted();
  const payload = await maybeDecompressSupercompressed(input, {
    ...(options.maxDecompressedBytes === undefined ? {} : { maxByteLength: options.maxDecompressedBytes }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  if (isDdsContainer(payload)) {
    const buf =
      payload.byteOffset === 0 && payload.byteLength === payload.buffer.byteLength
        ? payload.buffer
        : payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
    const parsed = parseBcDds(buf, {
      ...(options.srgbHint === undefined ? {} : { srgbHint: options.srgbHint }),
    });
    return ddsToDecodedTexturePayload(parsed);
  }

  if (isKtx2Container(payload)) {
    const container = parseKtx2Container(payload);
    if (container.kind === 'raw') {
      return extractRawKtx2Payload(container, async (compressed, scheme, expectedBytes) => {
        if (scheme === KTX2_SUPERCOMPRESSION_ZSTD) {
          return decodeBoundedZstd(compressed, {
            expectedByteLength: expectedBytes,
            ...(options.maxDecompressedBytes === undefined
              ? {}
              : { maxByteLength: options.maxDecompressedBytes }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
        }
        if (scheme === KTX2_SUPERCOMPRESSION_ZLIB) {
          return decodeBoundedWebStream(compressed, 'deflate', {
            expectedByteLength: expectedBytes,
            ...(options.maxDecompressedBytes === undefined
              ? {}
              : { maxByteLength: options.maxDecompressedBytes }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
        }
        throw new TypeError(`Unsupported KTX2 supercompression scheme ${scheme}.`);
      });
    }

    return transcodeKtx2Basisu(payload, {
      caps: options.caps,
      ...(options.usage === undefined ? {} : { usage: options.usage }),
      ...(options.preferCompactBc1 === undefined ? {} : { preferCompactBc1: options.preferCompactBc1 }),
      ...(options.srgbHint === undefined ? {} : { srgbOverride: options.srgbHint }),
      ...(options.basisWasmBinary === undefined ? {} : { wasmBinary: options.basisWasmBinary }),
      ...(options.basisWasmUrl === undefined ? {} : { wasmUrl: options.basisWasmUrl }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  throw new TypeError('Unrecognized binary texture container; expected DDS, DDS+Zstd, or KTX2.');
}
