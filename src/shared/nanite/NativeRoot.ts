import { captureResourceFields } from '../data/ResourceRequest.js';

/** One bounded v3 root block. Hash/CRC identify decoded UE bytes; storedByteLength identifies the meshopt HTTP body. */
export interface NativeRootRequest {
  readonly url: string;
  readonly byteLength: number;
  readonly storedByteLength: number;
  readonly sha256?: string;
  readonly crc32?: number;
}
/** Resource-owned native bytes and the admitted single-cluster compute ABI, transferred directly to Scene. */
export interface NativeRootData {
  readonly source: ArrayBuffer;
  readonly parameters: Uint32Array<ArrayBuffer>;
  readonly vertexCount: number;
  readonly triangleCount: number;
}
const fields = new Set(['url', 'byteLength', 'storedByteLength', 'sha256', 'crc32']);

/** Capture the external block descriptor once at the request boundary.
 * @param value URL, bounded encoded/decoded lengths and manifest integrity fields.
 * @returns Clone-safe descriptor for a single root, at most 1 MiB per representation.
 * @throws TypeError for unsupported fields, addresses, sizes or integrity values.
 */
export function readNativeRootRequest(value: unknown): NativeRootRequest {
  const raw = captureResourceFields(value, fields, 'native root');
  if (typeof raw.url !== 'string' || !/^https?:$/.test(new URL(raw.url).protocol)) {
    throw new TypeError('Native root requires an absolute HTTP URL.');
  }
  for (const field of ['byteLength', 'storedByteLength'] as const) {
    if (
      typeof raw[field] !== 'number' ||
      !Number.isSafeInteger(raw[field]) ||
      raw[field] < 1 ||
      raw[field] > 1048576
    ) {
      throw new TypeError('Native root exceeds the 1 MiB block bound.');
    }
  }
  if ((raw.byteLength as number) % 4 !== 0) {
    throw new TypeError('Invalid native root identity.');
  }
  return Object.freeze({
    url: raw.url,
    byteLength: raw.byteLength as number,
    storedByteLength: raw.storedByteLength as number,
  });
}

/** Admit transferred typed storage at the direct-port trust boundary; binary parsing stays with Resource.
 * @param value Structured-cloned result from Resource Worker.
 * @returns Owned raw page and fixed 32-word GPU ABI.
 * @throws TypeError for malformed or inconsistent transferred storage.
 */
export function readNativeRootData(value: unknown): NativeRootData {
  const raw = captureResourceFields(
    value,
    new Set(['source', 'parameters', 'vertexCount', 'triangleCount']),
    'native root result'
  );
  if (
    !(raw.source instanceof ArrayBuffer) ||
    raw.source.byteLength < 216 ||
    raw.source.byteLength > 1048576 ||
    !(raw.parameters instanceof Uint32Array) ||
    raw.parameters.length !== 32 ||
    raw.parameters[0] !== raw.vertexCount ||
    raw.parameters[1] !== raw.triangleCount ||
    (raw.vertexCount as number) < 1 ||
    (raw.vertexCount as number) > 256 ||
    (raw.triangleCount as number) < 1 ||
    (raw.triangleCount as number) > 128
  ) {
    throw new TypeError('Invalid native root transfer.');
  }
  return raw as unknown as NativeRootData;
}
