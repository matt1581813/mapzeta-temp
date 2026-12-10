import { maximumMeshoptGpuBytes, maximumMeshoptGpuChunks } from '../../gpu/codecs/MeshoptGpuDecoder.js';
import type { NativeStreamResult } from '../../../shared/nanite/NativeStream.js';

const maximumRootPages = 32;
// The codec allocates an eight-word task and two ten-word status records for each chunk.
const meshoptStagingBytesPerChunk = (8 + 10 + 10) * 4;

/**
 * Partition Resource replies in input order. Each grouped install owns at most 32 pages and
 * 8 MiB of staging (encoded, decoded, parameters and codec records), never mixing decoded and
 * GPU-encoded payloads or two pages for the same geometry bank. A pending reply can be held while
 * the preceding batch submits. Zero-byte or oversized pages use the single-page path.
 */
export async function* nativeRootBatches<
  T extends { readonly root: Extract<NativeStreamResult, { kind: 'page' }>; readonly bank?: unknown },
>(roots: Iterable<T> | AsyncIterable<T>, alignment: number): AsyncGenerator<readonly T[]> {
  let batch: T[] = [];
  let bytes = 0;
  let chunks = 0;
  for await (const item of roots) {
    const { encoding, parameters, source } = item.root.data;
    const isDecoded = encoding === undefined;
    // Zero-byte stub payloads cannot form a valid WebGPU storage buffer binding and stay single-page.
    const singlePage = isDecoded && source.byteLength === 0;
    let payloadBytes = parameters.byteLength;
    let decodedBytes = isDecoded ? source.byteLength : 0;
    const chunkCount = encoding?.chunks.length ?? 0;
    for (const chunk of encoding?.chunks ?? []) {
      payloadBytes += Math.ceil(chunk.storedByteLength / 4) * 4 + meshoptStagingBytesPerChunk;
      decodedBytes += chunk.paddedByteLength;
    }
    payloadBytes += Math.ceil(decodedBytes / alignment) * alignment;
    if (
      batch.length !== 0 &&
      (singlePage ||
        isDecoded !== (batch[0]!.root.data.encoding === undefined) ||
        (item.bank !== undefined && batch.some((existing) => existing.bank === item.bank)) ||
        bytes + payloadBytes > maximumMeshoptGpuBytes ||
        chunks + chunkCount > maximumMeshoptGpuChunks)
    ) {
      yield batch;
      batch = [];
      bytes = 0;
      chunks = 0;
    }
    batch.push(item);
    bytes += payloadBytes;
    chunks += chunkCount;
    if (
      batch.length === maximumRootPages ||
      singlePage ||
      bytes >= maximumMeshoptGpuBytes ||
      chunks >= maximumMeshoptGpuChunks
    ) {
      yield batch;
      batch = [];
      bytes = 0;
      chunks = 0;
    }
  }
  if (batch.length !== 0) {
    yield batch;
  }
}
