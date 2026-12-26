import { isGzipFrame, isZstdFrame } from '../../../shared/textures/TextureFormat.js';
import { ZSTDDecoder } from './zstddec_stream.mjs';

/** Hard ceiling for a single Zstd-supercompressed texture payload (128 MiB). */
export const DEFAULT_MAX_ZSTD_BYTES = 128 * 1024 * 1024;

export interface BoundedZstdOptions {
  readonly expectedByteLength?: number;
  readonly maxByteLength?: number;
  readonly signal?: AbortSignal;
}

let decoderSingleton: ZSTDDecoder | undefined;
let decoderInitPromise: Promise<ZSTDDecoder> | undefined;

async function ensureZstdDecoder(): Promise<ZSTDDecoder> {
  if (decoderSingleton !== undefined) {
    return decoderSingleton;
  }
  decoderInitPromise ??= (async () => {
    const decoder = new ZSTDDecoder();
    await decoder.init();
    decoderSingleton = decoder;
    return decoder;
  })();
  return decoderInitPromise;
}

/** Pre-initialize the Zstd WASM decoder singleton without blocking callers. */
export async function warmZstdDecoder(): Promise<void> {
  await ensureZstdDecoder();
}

/**
 * Decode a Zstandard frame with strict memory bounds (supports both known-size and streaming frames).
 * Used uniformly by DDS Zstd supercompression (`.dds.zst`) and KTX2 Zstd supercompression.
 */
export async function decodeBoundedZstd(
  input: ArrayBuffer | Uint8Array,
  options?: BoundedZstdOptions
): Promise<Uint8Array<ArrayBuffer>> {
  options?.signal?.throwIfAborted();
  const compressed = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isZstdFrame(compressed)) {
    throw new TypeError('Invalid Zstd frame magic.');
  }
  const maxBytes = options?.maxByteLength ?? DEFAULT_MAX_ZSTD_BYTES;
  const expected = options?.expectedByteLength;
  if (expected !== undefined && (expected < 0 || expected > maxBytes)) {
    throw new RangeError(`Expected Zstd output length ${expected} exceeds bound ${maxBytes}.`);
  }

  const decoder = await ensureZstdDecoder();
  options?.signal?.throwIfAborted();

  if (expected !== undefined && expected > 0) {
    const out = decoder.decode(compressed, expected);
    if (out.byteLength !== expected) {
      throw new RangeError(
        `Zstd decompressed length mismatch: expected ${expected} B, got ${out.byteLength} B.`
      );
    }
    return toOwnedArrayBufferView(out);
  }

  // Stream-decode so frames with unknown content size or malicious expansion ratios cannot OOM the worker.
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (const chunk of decoder.decodeStreaming([compressed])) {
    options?.signal?.throwIfAborted();
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      throw new RangeError(`Zstd decompressed payload exceeded maximum bound (${maxBytes} B).`);
    }
    chunks.push(chunk);
  }
  if (chunks.length === 1) {
    return toOwnedArrayBufferView(chunks[0]!);
  }
  const merged = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Decompress a Zlib (RFC 1950) or Gzip (RFC 1952) buffer via native streaming DecompressionStream with bounds.
 */
export async function decodeBoundedWebStream(
  input: Uint8Array,
  format: 'gzip' | 'deflate',
  options?: BoundedZstdOptions
): Promise<Uint8Array<ArrayBuffer>> {
  options?.signal?.throwIfAborted();
  const maxBytes = options?.maxByteLength ?? DEFAULT_MAX_ZSTD_BYTES;
  const expected = options?.expectedByteLength;
  if (expected !== undefined && (expected < 0 || expected > maxBytes)) {
    throw new RangeError(`Expected ${format} output length ${expected} exceeds bound ${maxBytes}.`);
  }
  let pos = 0;
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      options?.signal?.throwIfAborted();
      if (pos >= input.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(pos + 16384, input.byteLength);
      const copy = new Uint8Array(new ArrayBuffer(end - pos));
      copy.set(input.subarray(pos, end));
      pos = end;
      controller.enqueue(copy);
    },
  });
  const reader = source.pipeThrough(new DecompressionStream(format)).getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      options?.signal?.throwIfAborted();
      const step = await reader.read();
      if (step.done) {
        break;
      }
      totalBytes += step.value.byteLength;
      if (totalBytes > maxBytes) {
        throw new RangeError(`${format} decompressed payload exceeded maximum bound (${maxBytes} B).`);
      }
      chunks.push(step.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (expected !== undefined && expected > 0 && totalBytes !== expected) {
    throw new RangeError(
      `${format} decompressed length mismatch: expected ${expected} B, got ${totalBytes} B.`
    );
  }
  const merged = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Transparently decompress Zstd-supercompressed (e.g. `.dds.zst`) or Gzip-compressed payloads.
 * Returns the original view untouched when no outer compression frame header is present.
 */
export async function maybeDecompressSupercompressed(
  input: ArrayBuffer | Uint8Array<ArrayBuffer>,
  options?: BoundedZstdOptions
): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (isZstdFrame(bytes)) {
    return decodeBoundedZstd(bytes, options);
  }
  if (isGzipFrame(bytes)) {
    return decodeBoundedWebStream(bytes, 'gzip', options);
  }
  return bytes;
}

function toOwnedArrayBufferView(view: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    view.buffer instanceof ArrayBuffer &&
    view.byteOffset === 0 &&
    view.byteLength === view.buffer.byteLength
  ) {
    return view as Uint8Array<ArrayBuffer>;
  }
  const out = new Uint8Array(new ArrayBuffer(view.byteLength));
  out.set(view);
  return out;
}
