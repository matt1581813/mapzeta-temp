import {
  decodeMeshoptGpuMetadataBlock,
  loadEncodedMeshoptBlock,
  loadMeshoptGpuMetadataBlock,
  readNativeEncodedBytes,
} from '../codecs/meshopt/loadMeshoptBlock.js';
import { readMeshoptGpuMetadata } from '../../shared/data/MeshoptGpuData.js';
import type { MeshoptGpuRequest, MeshoptGpuMetadata } from '../../shared/data/MeshoptGpuData.js';
import type { ResourceBlockRequest } from '../../shared/data/ResourceBlock.js';

export type VerifiedMeshoptReader = (
  range: {
    readonly url: string;
    readonly byteLength: number;
    readonly offset: number;
    readonly total: number;
  },
  identity: string,
  verify: (bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal) => Promise<void>,
  block: string
) => Promise<ArrayBuffer>;

/** CPU metadata and exact encoded body use the existing bounded Resource network job; geometry is not decoded here. */
export function loadMeshoptGpuBlock(
  request: MeshoptGpuRequest,
  original: ResourceBlockRequest,
  signal: AbortSignal,
  readVerified?: VerifiedMeshoptReader,
  pageIndex?: number,
  borrowForDecode?: false
): Promise<{ source: ArrayBuffer; metadata: MeshoptGpuMetadata; metadataBytes: number }>;
export function loadMeshoptGpuBlock(
  request: MeshoptGpuRequest,
  original: ResourceBlockRequest,
  signal: AbortSignal,
  readVerified: VerifiedMeshoptReader | undefined,
  pageIndex: number,
  borrowForDecode: boolean
): Promise<{
  source: ArrayBuffer | Uint8Array<ArrayBuffer>;
  metadata: MeshoptGpuMetadata;
  metadataBytes: number;
}>;
export async function loadMeshoptGpuBlock(
  request: MeshoptGpuRequest,
  original: ResourceBlockRequest,
  signal: AbortSignal,
  readVerified?: VerifiedMeshoptReader,
  pageIndex = 0,
  borrowForDecode = false
): Promise<{
  source: ArrayBuffer | Uint8Array<ArrayBuffer>;
  metadata: MeshoptGpuMetadata;
  metadataBytes: number;
}> {
  const metadataRange = request.metadata;
  const bodyRange = request.source;
  const metadataLength = metadataRange.storedByteLength;
  const adjacent =
    metadataRange.url === bodyRange.url &&
    metadataRange.containerByteLength === bodyRange.containerByteLength &&
    metadataRange.storedByteOffset + metadataLength === bodyRange.storedByteOffset;
  if (readVerified !== undefined) {
    const identity = JSON.stringify([
      metadataRange.storedByteOffset,
      metadataLength,
      bodyRange.storedByteOffset,
      bodyRange.storedByteLength,
    ]);
    if (adjacent) {
      return await _readCached(
        readVerified,
        {
          url: metadataRange.url,
          offset: metadataRange.storedByteOffset,
          total: metadataRange.containerByteLength,
          byteLength: metadataLength + bodyRange.storedByteLength,
        },
        identity,
        async (bytes, active) => {
          const parameters = await decodeMeshoptGpuMetadataBlock(
            bytes.subarray(0, metadataLength),
            metadataRange,
            active
          );
          const source = borrowForDecode
            ? bytes.subarray(metadataLength)
            : bytes.slice(metadataLength).buffer;
          return _result(parameters, source, request, original);
        },
        signal,
        pageIndex + '/pair'
      );
    }
    const parameters = await _readCached(
      readVerified,
      _range(metadataRange),
      identity + ':metadata',
      async (bytes, active) => {
        const decoded = await decodeMeshoptGpuMetadataBlock(bytes, metadataRange, active);
        readMeshoptGpuMetadata(decoded, request.source.byteLength, original);
        return decoded;
      },
      signal,
      pageIndex + '/metadata'
    );
    const source = await _readCached(
      readVerified,
      _range(bodyRange),
      identity + ':source',
      async (bytes) => bytes.slice().buffer,
      signal,
      pageIndex + '/source'
    );
    return _result(parameters, source, request, original);
  }
  // The pair uses the original byte identities and the normal HTTP Content-Range check.
  const pair = adjacent
    ? await readNativeEncodedBytes(
        { url: metadataRange.url, storedByteLength: metadataLength + bodyRange.storedByteLength },
        signal,
        {
          storedByteOffset: metadataRange.storedByteOffset,
          storedByteLength: metadataLength + bodyRange.storedByteLength,
          containerByteLength: metadataRange.containerByteLength,
        }
      )
    : undefined;
  const [parameters, source] = await Promise.allSettled(
    pair === undefined
      ? [
          loadMeshoptGpuMetadataBlock(metadataRange, signal, metadataRange),
          loadEncodedMeshoptBlock(bodyRange, signal, bodyRange),
        ]
      : [
          decodeMeshoptGpuMetadataBlock(pair.subarray(0, metadataLength), metadataRange, signal),
          pair.slice(metadataLength).buffer,
        ]
  );
  if (parameters.status === 'rejected') {
    throw parameters.reason;
  }
  if (source.status === 'rejected') {
    throw source.reason;
  }
  signal.throwIfAborted();
  return _result(parameters.value, source.value, request, original);
}

function _result<Source extends ArrayBuffer | Uint8Array<ArrayBuffer>>(
  parameters: ArrayBuffer,
  source: Source,
  request: MeshoptGpuRequest,
  original: ResourceBlockRequest
) {
  const metadata = readMeshoptGpuMetadata(parameters, request.source.byteLength, original);
  // Cache owns expanded parameters, not their smaller disk representation; charge the original retained layout.
  return {
    source,
    metadata,
    metadataBytes: 128 + metadata.parameters.byteLength + metadata.encoding.chunks.length * 52,
  };
}

function _range(block: MeshoptGpuRequest['source']) {
  return {
    url: block.url,
    offset: block.storedByteOffset,
    total: block.containerByteLength,
    byteLength: block.storedByteLength,
  };
}

async function _readCached<T>(
  read: VerifiedMeshoptReader,
  range: Parameters<VerifiedMeshoptReader>[0],
  identity: string,
  decode: (bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  block: string
): Promise<T> {
  let prepared: T | undefined;
  const bytes = await read(
    range,
    identity,
    async (body, active) => {
      prepared = await decode(body, active);
    },
    block
  );
  signal.throwIfAborted();
  return prepared ?? (await decode(new Uint8Array(bytes), signal));
}
