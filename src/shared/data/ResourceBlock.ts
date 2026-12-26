import { captureResourceFields } from './ResourceRequest.js';

/** Content-identified bounded block descriptor shared by Meshopt geometry and GPU metadata loaders. */
export interface ResourceBlockRequest {
  readonly url: string;
  readonly byteLength: number;
  readonly storedByteLength: number;
  readonly sha256?: string;
  readonly crc32?: number;
}

/** Bounded HTTP Range slice inside a larger container file. */
export interface ResourceByteRange {
  readonly storedByteOffset: number;
  readonly storedByteLength: number;
  readonly containerByteLength: number;
  readonly paddedByteLength?: number;
}

const blockFields = new Set(['url', 'byteLength', 'storedByteLength', 'sha256', 'crc32']);

/** Capture and validate a bounded (<= 1 MiB, 4-byte aligned) HTTP block descriptor. */
export function readResourceBlockRequest(value: unknown): ResourceBlockRequest {
  const raw = captureResourceFields(value, blockFields, 'resource block');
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
