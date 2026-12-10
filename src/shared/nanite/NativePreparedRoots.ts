import { captureResourceFields } from '../data/ResourceRequest.js';
import { nativeRootCatalogMaxBytes } from './NativeRootCatalogLayout.js';

export const maximumPreparedRoots = 4096;
export const maximumPreparedRootsPerBatch = 32;
export const maximumPreparedRootBatchBytes = 8 * 1024 * 1024;
export const preparedRootBatchMagic = 0x42525a4d;
export const preparedRootBatchVersion = 2;
export const preparedGlassMagic = 0x42475a4d;

/** Exact size and identity of a prebuilt startup object served over HTTP. */
export interface NativePreparedBlock {
  readonly url: string;
  readonly byteLength: number;
  readonly sha256?: string;
}

/** Contiguous resource ordinals in one baked root packet. */
export interface NativePreparedRootBatch {
  readonly first: number;
  readonly count: number;
  readonly block: NativePreparedBlock;
}

/** Offline summary used by the same device-specific geometry allocation planner. Values count elements. */
export interface NativeStorageRequirements {
  readonly pageVertices: number;
  /** Largest per-page compact index reservation, including all placements of its geometry. */
  readonly pageIndices: number;
  readonly rootVertices: number;
  /** Sum of root index reservations with placement multiplicity. */
  readonly rootIndices: number;
  readonly pages: number;
}

/** Recorded by the exporter in the collection catalog. Presence selects prepared loading. */
export interface NativePreparedRoots {
  readonly catalog: NativePreparedBlock;
  readonly batches: readonly NativePreparedRootBatch[];
  readonly storage: NativeStorageRequirements;
  /** Exact decoded glass batches in collection glass order. Older catalogs omit these. */
  readonly glassBatches?: readonly NativePreparedRootBatch[];
}

function _integer(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError('Invalid native startup address or size.');
  }
  return value;
}

function _block(value: unknown, maximum: number, baseUrl?: string): NativePreparedBlock {
  const fields = captureResourceFields(
    value,
    new Set(['url', 'byteLength', 'sha256']),
    'native startup block'
  );
  if (typeof fields.url !== 'string') {
    throw new TypeError('Invalid native startup block identity.');
  }
  const url = new URL(fields.url, baseUrl);
  if (!/^https?:$/.test(url.protocol)) {
    throw new TypeError('Native startup requires HTTP(S).');
  }
  return {
    url: baseUrl === undefined ? fields.url : url.href,
    byteLength: _integer(fields.byteLength, 16, maximum),
  };
}

/** Admit the compact catalog's transport descriptor. */
export function readNativeRootCatalogBlock(value: unknown, baseUrl?: string): NativePreparedBlock {
  return _block(value, nativeRootCatalogMaxBytes, baseUrl);
}

/** Admit one bounded root packet before scheduling or reading it. */
export function readNativePreparedRootBatch(value: unknown, baseUrl?: string): NativePreparedRootBatch {
  const fields = captureResourceFields(value, new Set(['first', 'count', 'block']), 'native root batch');
  const first = _integer(fields.first, 0, maximumPreparedRoots - 1);
  const count = _integer(fields.count, 1, maximumPreparedRootsPerBatch);
  if (first + count > maximumPreparedRoots) {
    throw new RangeError('Native root batch exceeds catalog bounds.');
  }
  return { first, count, block: _block(fields.block, maximumPreparedRootBatchBytes, baseUrl) };
}

function _batches(
  value: unknown,
  count: number,
  origin: string,
  baseUrl?: string
): readonly NativePreparedRootBatch[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > count) {
    throw new RangeError('Invalid native startup batch count.');
  }
  let ordinal = 0;
  const batches = value.map((row) => {
    const batch = readNativePreparedRootBatch(row, baseUrl);
    if (batch.first !== ordinal || new URL(batch.block.url).origin !== origin) {
      throw new Error('Native startup packets require contiguous ordinals and a shared origin.');
    }
    ordinal += batch.count;
    return batch;
  });
  if (ordinal !== count) {
    throw new Error('Native startup packets do not cover the collection.');
  }
  return batches;
}

/** Admit the startup manifest once at collection creation, including coverage and allocation inputs. */
export function readNativePreparedRoots(
  value: unknown,
  resourceCount: number,
  glassCount = 0,
  baseUrl?: string
): NativePreparedRoots {
  const fields = captureResourceFields(
    value,
    new Set(['catalog', 'batches', 'storage', 'glassBatches']),
    'native prepared roots'
  );
  const catalog = _block(fields.catalog, nativeRootCatalogMaxBytes, baseUrl);
  const origin = new URL(catalog.url).origin;
  if (baseUrl !== undefined && origin !== new URL(baseUrl).origin) {
    throw new TypeError('The Nanite manifest and its package must use the same origin.');
  }
  const batches = _batches(fields.batches, resourceCount, origin, baseUrl);
  const glassBatches =
    fields.glassBatches === undefined
      ? undefined
      : _batches(fields.glassBatches, glassCount, origin, baseUrl);
  const storage = captureResourceFields(
    fields.storage,
    new Set(['pageVertices', 'pageIndices', 'rootVertices', 'rootIndices', 'pages']),
    'native storage requirements'
  );
  return {
    catalog,
    batches,
    ...(glassBatches === undefined ? {} : { glassBatches }),
    storage: {
      pageVertices: _integer(storage.pageVertices, 1, 0xffffffff),
      pageIndices: _integer(storage.pageIndices, 1, 0xffffffff),
      rootVertices: _integer(storage.rootVertices, 1, 0xffffffff),
      rootIndices: _integer(storage.rootIndices, 1, 0xffffffff),
      pages: _integer(storage.pages, resourceCount, 0xffffffff),
    },
  };
}
