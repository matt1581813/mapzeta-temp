import { MeshoptDecoder } from './meshopt_decoder.mjs';
import { decodeBoundedGzip } from './boundedGunzip.js';
import { runWorkerCpu } from '../../scheduler/workerCpuBudget.js';
import type { NativeRootRequest } from '../../../shared/nanite/NativeRoot.js';
import type { NativeDetailRequest } from '../../../shared/nanite/NativeGeometry.js';

/** Bounded HTTP/Range,meshopt and integrity boundary shared by native pages and ordinary geometry.
 * Legacy native-root error wording is retained for existing consumers.
 * @param request Admitted encoded/decoded content identity.
 * @param signal Existing Resource job lifetime.
 * @param encoding Fixed caller-owned codec role;not externally selected in the frame loop.
 * @param range Optional admitted independent native-page Range.
 * @returns Owned exact decoded bytes.
 * @throws Actual transport,codec,integrity or cancellation failure.
 */
export async function loadMeshoptBlock(
  request: NativeRootRequest,
  signal: AbortSignal,
  encoding: { readonly mode: 'vertex' | 'indexSequence'; readonly stride: 4 | 12 },
  range?: NativeDetailRequest
): Promise<ArrayBuffer> {
  const encoded = await readNativeEncodedBytes(request, signal, range);
  return _decodeMeshopt(encoded, request, signal, encoding, range?.paddedByteLength ?? request.byteLength);
}

/** CPU-only metadata framing: existing meshopt blocks and compact-layout gzip blocks share the same Range/hash contract. */
export async function loadMeshoptGpuMetadataBlock(
  request: NativeRootRequest,
  signal: AbortSignal,
  range: ByteRange
): Promise<ArrayBuffer> {
  const encoded = await readNativeEncodedBytes(request, signal, range);
  return decodeMeshoptGpuMetadataBlock(encoded, request, signal);
}

/** Decode and validate one admitted metadata range, whether it arrived alone or in a paired read. */
export async function decodeMeshoptGpuMetadataBlock(
  encoded: Uint8Array<ArrayBuffer>,
  request: NativeRootRequest,
  signal: AbortSignal
): Promise<ArrayBuffer> {
  if (encoded[0] !== 0x1f || encoded[1] !== 0x8b) {
    return _decodeMeshopt(encoded, request, signal, { mode: 'vertex', stride: 4 }, request.byteLength);
  }
  try {
    return await runWorkerCpu(() => decodeBoundedGzip(encoded, request.byteLength, signal), 0);
  } catch (error: unknown) {
    signal.throwIfAborted();
    if (!(error instanceof TypeError) || error.message !== 'Invalid gzip data.') {
      throw error;
    }
  }
  // Replay structural corruption through the original bounded native DecompressionStream to preserve
  // platform-specific error wording. Length overflow and cancellation never enter this path.
  const decoded = new Uint8Array(request.byteLength);
  let inputOffset = 0;
  // Small compressed input chunks bound each native inflate burst before the output-size check can run.
  // This handles untrusted gzip at the resource boundary, never in frame preparation.
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      signal.throwIfAborted();
      if (inputOffset === encoded.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(inputOffset + 1024, encoded.byteLength);
      controller.enqueue(encoded.subarray(inputOffset, end));
      inputOffset = end;
    },
  });
  const reader = source.pipeThrough(new DecompressionStream('gzip')).getReader();
  let offset = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) {
        break;
      }
      if (offset + chunk.value.byteLength > decoded.byteLength) {
        throw new RangeError('GPU metadata decompressed length mismatch.');
      }
      decoded.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (offset !== decoded.byteLength) {
    throw new RangeError('GPU metadata decompressed length mismatch.');
  }
  signal.throwIfAborted();
  return decoded.buffer;
}

/** @private Decode only a bounded admitted representation; metadata and geometry share the original integrity semantics. */
async function _decodeMeshopt(
  encoded: Uint8Array<ArrayBuffer>,
  request: NativeRootRequest,
  signal: AbortSignal,
  encoding: { readonly mode: 'vertex' | 'indexSequence'; readonly stride: 4 | 12 },
  paddedByteLength: number
): Promise<ArrayBuffer> {
  await MeshoptDecoder.ready;
  signal.throwIfAborted();
  const decoded = new Uint8Array(paddedByteLength);
  if (encoding.mode === 'vertex') {
    MeshoptDecoder.decodeVertexBuffer(
      decoded,
      decoded.byteLength / encoding.stride,
      encoding.stride,
      encoded
    );
  } else {
    MeshoptDecoder.decodeIndexSequence(decoded, decoded.byteLength / 4, 4, encoded);
  }
  const bytes = decoded.subarray(0, request.byteLength);
  signal.throwIfAborted();
  return bytes.byteLength === decoded.byteLength ? decoded.buffer : bytes.slice().buffer;
}

type ByteRange = Pick<NativeDetailRequest, 'storedByteOffset' | 'storedByteLength' | 'containerByteLength'>;

/** Fetch/hash the new profile's encoded GPU body in Resource; no meshopt decode occurs here. */
export async function loadEncodedMeshoptBlock(
  request: NativeRootRequest,
  signal: AbortSignal,
  range: ByteRange
): Promise<ArrayBuffer> {
  const encoded = await readNativeEncodedBytes(request, signal, range);
  return encoded.buffer;
}

/** Original bounded HTTP/Range body boundary, shared without changing its legacy error semantics. */
export async function readNativeEncodedBytes(
  request: Pick<NativeRootRequest, 'url' | 'storedByteLength'>,
  signal: AbortSignal,
  range?: ByteRange
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(
    request.url,
    range === undefined
      ? { signal }
      : {
          signal,
          headers: {
            Range: `bytes=${range.storedByteOffset}-${range.storedByteOffset + range.storedByteLength - 1}`,
          },
        }
  );
  if (response.status !== (range === undefined ? 200 : 206)) {
    await response.body?.cancel();
    throw new Error(`Native root HTTP ${response.status}.`);
  }
  if (
    range !== undefined &&
    response.headers.get('Content-Range') !==
      `bytes ${range.storedByteOffset}-${range.storedByteOffset + range.storedByteLength - 1}/${range.containerByteLength}`
  ) {
    await response.body?.cancel();
    throw new Error('Native detail Content-Range mismatch.');
  }
  // Bound the body while receiving it; an incorrect Content-Length must not allocate an arbitrary response.
  const encoded = new Uint8Array(request.storedByteLength);
  const reader = response.body!.getReader();
  let offset = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      if (offset + chunk.value.byteLength > encoded.byteLength) {
        throw new RangeError('Native root encoded length mismatch.');
      }
      encoded.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (offset !== encoded.byteLength) {
    throw new RangeError('Native root encoded length mismatch.');
  }
  return encoded;
}
