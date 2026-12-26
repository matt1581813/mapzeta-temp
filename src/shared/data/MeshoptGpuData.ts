import { captureResourceFields } from './ResourceRequest.js';
import { expandMeshoptGpuMetadata } from './CompactMeshoptGpuMetadata.js';
import { readResourceBlockRequest } from './ResourceBlock.js';
import type { ResourceBlockRequest } from './ResourceBlock.js';

/** Explicit new asset profile. Metadata records ordered chunk offsets and lengths.
 */
export interface MeshoptGpuChunk {
  readonly byteOffset: number;
  readonly storedByteLength: number;
  readonly byteLength: number;
  readonly paddedByteLength: number;
  readonly sha256?: string;
  readonly crc32?: number;
}
export interface MeshoptGpuEncoding {
  readonly mode: 'vertex' | 'indexSequence';
  readonly stride: 4 | 12;
  readonly byteLength: number;
  readonly chunks: readonly MeshoptGpuChunk[];
}
/** metadata is CPU parameter data (meshopt v1 or compact gzip); source is the exact integrity-identified encoded GPU body. */
export interface MeshoptGpuRange extends ResourceBlockRequest {
  readonly storedByteOffset: number;
  readonly containerByteLength: number;
}
export interface MeshoptGpuRequest {
  readonly metadata: MeshoptGpuRange;
  readonly source: MeshoptGpuRange;
}

const rangeFields = new Set([
  'url',
  'byteLength',
  'storedByteLength',
  'sha256',
  'crc32',
  'storedByteOffset',
  'containerByteLength',
]);
export function readMeshoptGpuRequest(value: unknown): MeshoptGpuRequest {
  const raw = captureResourceFields(value, new Set(['metadata', 'source']), 'GPU meshopt request');
  const metadata = _range(raw.metadata);
  const source = _range(raw.source);
  if (
    new URL(metadata.url).origin !== new URL(source.url).origin ||
    source.byteLength !== source.storedByteLength
  ) {
    throw new TypeError('GPU meshopt source identity/origin mismatch.');
  }
  return Object.freeze({ metadata, source });
}
function _range(value: unknown): MeshoptGpuRange {
  const raw = captureResourceFields(value, rangeFields, 'GPU meshopt range');
  const block = readResourceBlockRequest({
    url: raw.url,
    byteLength: raw.byteLength,
    storedByteLength: raw.storedByteLength,
  });
  if (
    !Number.isSafeInteger(raw.storedByteOffset) ||
    (raw.storedByteOffset as number) < 0 ||
    !Number.isSafeInteger(raw.containerByteLength) ||
    (raw.storedByteOffset as number) + block.storedByteLength > (raw.containerByteLength as number)
  ) {
    throw new TypeError('Invalid GPU meshopt range.');
  }
  return Object.freeze({
    ...block,
    storedByteOffset: raw.storedByteOffset as number,
    containerByteLength: raw.containerByteLength as number,
  });
}

/** New direct-port encoded ownership, admitted once when crossing into Scene. */
export function readMeshoptGpuEncoding(value: unknown, sourceBytes: number): MeshoptGpuEncoding {
  const raw = captureResourceFields(
    value,
    new Set(['mode', 'stride', 'byteLength', 'chunks']),
    'GPU meshopt encoding'
  );
  if (
    (raw.mode !== 'vertex' && raw.mode !== 'indexSequence') ||
    (raw.stride !== 4 && raw.stride !== 12) ||
    (raw.mode === 'indexSequence' && raw.stride !== 4) ||
    !Number.isSafeInteger(raw.byteLength) ||
    (raw.byteLength as number) < 1 ||
    (raw.byteLength as number) > 8 * 1024 * 1024 ||
    !Array.isArray(raw.chunks) ||
    raw.chunks.length < 1 ||
    raw.chunks.length > 2048
  ) {
    throw new TypeError('Invalid GPU meshopt encoding.');
  }
  let decoded = 0;
  let end = 0;
  const values = raw.chunks;
  const chunks = values.map((value, index): MeshoptGpuChunk => {
    const d = captureResourceFields(
      value,
      new Set(['byteOffset', 'storedByteLength', 'byteLength', 'paddedByteLength', 'sha256', 'crc32']),
      'GPU meshopt chunk'
    );
    for (const name of ['byteOffset', 'storedByteLength', 'byteLength', 'paddedByteLength']) {
      if (!Number.isSafeInteger(d[name]) || (d[name] as number) < (name === 'byteOffset' ? 0 : 1)) {
        throw new TypeError('Invalid GPU meshopt chunk integer.');
      }
    }
    if (
      (d.byteOffset as number) < end ||
      (d.byteOffset as number) + (d.storedByteLength as number) > sourceBytes ||
      (d.paddedByteLength as number) % (raw.stride as number) !== 0 ||
      (d.paddedByteLength as number) < (d.byteLength as number) ||
      (d.paddedByteLength as number) - (d.byteLength as number) > 3 ||
      (index + 1 < values.length && d.paddedByteLength !== d.byteLength)
    ) {
      throw new TypeError('Invalid GPU meshopt chunk layout/integrity.');
    }
    end = (d.byteOffset as number) + (d.storedByteLength as number);
    decoded += d.byteLength as number;
    return Object.freeze(d as unknown as MeshoptGpuChunk);
  });
  if (decoded !== raw.byteLength) {
    throw new TypeError('GPU meshopt decoded extent mismatch.');
  }
  return Object.freeze({
    mode: raw.mode,
    stride: raw.stride,
    byteLength: decoded,
    chunks: Object.freeze(chunks),
  });
}

/** Binary metadata v1/v2; raw geometry is never present in this CPU payload. */
export interface MeshoptGpuMetadata {
  readonly role: number;
  readonly pageIndex: number;
  readonly vertexBase: number;
  readonly indexBase: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly clusterCount: number;
  readonly referenceCount: number;
  readonly parameters: Uint32Array<ArrayBuffer>;
  readonly minimum: readonly number[];
  readonly maximum: readonly number[];
  readonly encoding: MeshoptGpuEncoding;
}
export function readMeshoptGpuMetadata(
  bytes: ArrayBuffer,
  sourceBytes: number,
  original: ResourceBlockRequest
): MeshoptGpuMetadata {
  if (bytes.byteLength < 128 || bytes.byteLength % 4 !== 0) {
    throw new TypeError('Invalid GPU meshopt metadata size.');
  }
  // Only compact assets pay CPU reconstruction; v1 storage and the installation ABI stay unchanged.
  if (new Uint32Array(bytes)[1] === 2) {
    bytes = expandMeshoptGpuMetadata(bytes);
  }
  const words = new Uint32Array(bytes);
  const floats = new Float32Array(bytes);
  const parameters = words[10]!;
  const count = words[11]!;
  if (
    words[0] !== 0x4d5a4750 ||
    words[1] !== 1 ||
    words[2]! > 2 ||
    parameters > 512 * 320 ||
    count < 1 ||
    count > 2048 ||
    words.length !== 32 + parameters + count * 13 ||
    words[12] !== original.byteLength
  ) {
    throw new TypeError('Invalid GPU meshopt metadata header.');
  }
  const chunks: MeshoptGpuChunk[] = [];
  for (let chunk = 0; chunk < count; chunk++) {
    const base = 32 + parameters + chunk * 13;
    chunks.push({
      byteOffset: words[base]!,
      storedByteLength: words[base + 1]!,
      byteLength: words[base + 2]!,
      paddedByteLength: words[base + 3]!,
    });
  }
  const encoding = readMeshoptGpuEncoding(
    {
      mode: words[13] === 0 ? 'vertex' : words[13] === 2 ? 'indexSequence' : undefined,
      stride: words[14],
      byteLength: words[12],
      chunks,
    },
    sourceBytes
  );
  const minimum = Array.from(floats.subarray(25, 28));
  const maximum = Array.from(floats.subarray(28, 31));
  for (let axis = 0; axis < 3; axis++) {
    if (
      !Number.isFinite(minimum[axis]) ||
      !Number.isFinite(maximum[axis]) ||
      minimum[axis]! > maximum[axis]!
    ) {
      throw new TypeError('Invalid GPU meshopt bounds.');
    }
  }
  return {
    role: words[2]!,
    pageIndex: words[3]!,
    vertexBase: words[4]!,
    indexBase: words[5]!,
    vertexCount: words[6]!,
    triangleCount: words[7]!,
    clusterCount: words[8]!,
    referenceCount: words[9]!,
    parameters: words.slice(32, 32 + parameters),
    minimum,
    maximum,
    encoding,
  };
}
