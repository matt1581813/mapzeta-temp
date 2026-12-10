import { captureResourceFields } from '../data/ResourceRequest.js';
import { readNativeRootRequest } from './NativeRoot.js';
import { readNativeGeometryCatalog, readNativeGeometryData } from './NativeGeometry.js';
import { NATIVE_RESOURCE_MAXIMUM_CLUSTERS, NATIVE_STREAM_MAXIMUM_PAGES } from './NativeProfileLimits.js';
import { readNativeLodDirectory } from './NativeLodDirectory.js';
import { adoptNativeLodBinaryDirectory } from './NativeLodBinaryDirectory.js';
import {
  maximumPreparedRoots,
  maximumPreparedRootsPerBatch,
  readNativePreparedRootBatch,
  readNativeRootCatalogBlock,
} from './NativePreparedRoots.js';
import type { NativePreparedBlock, NativePreparedRootBatch } from './NativePreparedRoots.js';
import type { NativeRootRequest } from './NativeRoot.js';
import type { NativeGeometryRequest, NativeGeometryData } from './NativeGeometry.js';
import type { NativeLodCluster, NativeLodDirectory } from './NativeLodDirectory.js';

export interface NativeStreamOpen {
  readonly action: 'open';
  readonly directory: NativeRootRequest;
  readonly geometry: NativeGeometryRequest;
}

export interface NativeStreamPageRequest {
  readonly action: 'page';
  readonly key: string;
  readonly pageIndex: number;
  readonly url: string;
}

/** Direct Scene/Resource operations. Page keys retain the original sidecar SHA across both startup formats. */
export interface FeatureLookup {
  readonly action: 'pickFeature';
  readonly token: string;
  readonly url: string;
  readonly total: number;
  readonly length: number;
  readonly geometry: number;
  readonly component: number;
  readonly page: number;
  readonly cluster: number;
  readonly triangle: number;
  readonly vertex: number;
}
export interface FeatureIdentity {
  readonly featureId?: number | bigint;
  readonly sourceMesh?: number;
  readonly sourcePrimitive?: number;
  readonly metadata?: { readonly propertyTable: number; readonly row: number };
}
export type NativeStreamRequest =
  | FeatureLookup
  | NativeStreamOpen
  | NativeStreamPageRequest
  | { readonly action: 'preparePages'; readonly pages: readonly NativeStreamPageRequest[] }
  | { readonly action: 'readPreparedBlock'; readonly block: NativePreparedBlock }
  | { readonly action: 'close'; readonly key: string }
  | { readonly action: 'closeMany'; readonly keys: readonly string[] }
  | { readonly action: 'mountPreparedRoots'; readonly catalog: NativePreparedBlock }
  | {
      readonly action: 'openPreparedRoots';
      readonly key: string;
      readonly batch: NativePreparedRootBatch;
      readonly withRouting?: true;
    }
  | { readonly action: 'releasePreparedRoots'; readonly key: string; readonly keep: boolean };
/** Page results own their installation arrays; retained Resource address metadata uses separate allocations. */
export interface NativeStreamPageResult {
  readonly kind: 'page';
  readonly key: string;
  readonly pageIndex: number;
  readonly vertexBase: number;
  readonly indexBase: number;
  readonly data: NativeGeometryData;
}

export type NativeStreamPageRead =
  NativeStreamPageResult | { readonly kind: 'pageError'; readonly message: string };
type PreparedPages = { readonly kind: 'preparedPages'; readonly rows: readonly NativeStreamPageRead[] };

/** The binary catalog remains in Resource Worker. Scene only needs each detail page's URL and budget charge. */
export interface NativePreparedPageRoutes {
  readonly urls: readonly string[];
  readonly bytes: Uint32Array<ArrayBuffer>;
}

interface NativePreparedRows<Directory> {
  readonly kind: 'preparedRoots';
  readonly key: string;
  readonly rows: readonly {
    readonly directory: Directory;
    readonly root: NativeStreamPageResult;
    readonly topology?: Uint32Array<ArrayBuffer>;
    readonly routing?: NativePreparedPageRoutes;
  }[];
}

type NativeStreamSingleResult =
  | {
      readonly kind: 'opened';
      readonly key: string;
      readonly directory: NativeLodDirectory<readonly NativeLodCluster[]>;
    }
  | NativeStreamPageResult
  | PreparedPages
  | { readonly kind: 'feature'; readonly identity: FeatureIdentity }
  | { readonly kind: 'preparedBlock'; readonly bytes: ArrayBuffer }
  | { readonly kind: 'closed'; readonly key: string }
  | { readonly kind: 'preparedCatalog'; readonly key: string; readonly count: number };
export type NativeStreamResult = NativeStreamSingleResult | NativePreparedRows<NativeLodDirectory>;
/** Only the direct port transfers binary directory ownership. Scene adopts views over the received bytes. */
export type NativeStreamReply = NativeStreamSingleResult | NativePreparedRows<ArrayBuffer>;
/**
 * @private Capture one content identity, not a per-frame serialization key.
 */
function _key(value: unknown): string {
  if (typeof value !== 'string' || !value.length) {
    throw new TypeError('Invalid native stream key.');
  }
  return value;
}
/**
 * @private Check a newly received integral address at its protocol boundary.
 */
function _integer(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new TypeError('Invalid native stream address.');
  }
  return value;
}
/** Capture one new native stream operation before scheduling it.
 * @param value Open descriptor/full transport catalog, one page request, or explicit close by known content SHA.
 * @returns Clone-safe operation; no HTTP or GPU work starts here.
 * @throws TypeError for unsupported fields, inconsistent origin/catalog or invalid addresses.
 */
export function readNativeStreamRequest(value: unknown): NativeStreamRequest {
  const d = captureResourceFields(
    value,
    new Set([
      'action',
      'directory',
      'geometry',
      'key',
      'keys',
      'pageIndex',
      'url',
      'catalog',
      'batch',
      'total',
      'length',
      'component',
      'page',
      'cluster',
      'triangle',
      'vertex',
      'token',
      'withRouting',
      'keep',
      'pages',
      'block',
    ]),
    'native stream'
  );
  if (d.action === 'open') {
    const directory = readNativeRootRequest(d.directory);
    const geometry = readNativeGeometryCatalog(d.geometry);
    if (
      geometry.cut !== 'root' ||
      geometry.details.length + 1 !== geometry.pageCount ||
      new URL(directory.url).origin !== new URL(geometry.root.url).origin
    ) {
      throw new TypeError('Native stream requires a complete same-origin catalog.');
    }
    return { action: 'open', directory, geometry };
  }
  if (d.action === 'pickFeature') {
    const numeric = (key: string) => _integer(d[key], 0xffffffff);
    const total = numeric('total'),
      length = numeric('length');
    if (length < 56 || length > total) throw new RangeError('Invalid MZFT directory length.');
    return {
      action: 'pickFeature',
      token: _key(d.token),
      url: new URL(_key(d.url)).href,
      total,
      length,
      component: numeric('component'),
      geometry: numeric('geometry'),
      page: numeric('page'),
      cluster: numeric('cluster'),
      triangle: numeric('triangle'),
      vertex: numeric('vertex'),
    };
  }
  if (d.action === 'mountPreparedRoots') {
    return { action: 'mountPreparedRoots', catalog: readNativeRootCatalogBlock(d.catalog) };
  }
  if (d.action === 'readPreparedBlock') {
    return { action: 'readPreparedBlock', block: readNativeRootCatalogBlock(d.block) };
  }
  if (d.action === 'preparePages') {
    if (!Array.isArray(d.pages) || d.pages.length === 0 || d.pages.length > maximumPreparedRootsPerBatch) {
      throw new RangeError('Invalid native detail batch count.');
    }
    const pages = d.pages.map((value) => {
      const page = captureResourceFields(
        value,
        new Set(['action', 'key', 'pageIndex', 'url']),
        'native detail'
      );
      return _pageRequest(page, _key(page.key));
    });
    const origin = new URL(pages[0]!.url).origin;
    if (pages.some((page) => new URL(page.url).origin !== origin)) {
      throw new TypeError('A native detail batch must share one server origin.');
    }
    return { action: 'preparePages', pages };
  }
  if (d.action === 'closeMany') {
    if (!Array.isArray(d.keys) || d.keys.length === 0 || d.keys.length > maximumPreparedRoots) {
      throw new RangeError('Invalid native stream close count.');
    }
    return { action: 'closeMany', keys: d.keys.map(_key) };
  }
  const key = _key(d.key);
  if (d.action === 'openPreparedRoots') {
    if (d.withRouting !== undefined && d.withRouting !== true) {
      throw new TypeError('Invalid native routing request.');
    }
    return {
      action: 'openPreparedRoots',
      key,
      batch: readNativePreparedRootBatch(d.batch),
      ...(d.withRouting === true ? { withRouting: true } : {}),
    };
  }
  if (d.action === 'releasePreparedRoots' && typeof d.keep === 'boolean') {
    return { action: 'releasePreparedRoots', key, keep: d.keep };
  }
  if (d.action === 'close') {
    return { action: 'close', key };
  }
  return _pageRequest(d, key);
}

function _pageRequest(d: Record<string, unknown>, key: string): NativeStreamPageRequest {
  if (d.action !== 'page' || typeof d.url !== 'string' || !/^https?:$/.test(new URL(d.url).protocol)) {
    throw new TypeError('Invalid native stream operation.');
  }
  return {
    action: 'page',
    key,
    pageIndex: _integer(d.pageIndex, NATIVE_STREAM_MAXIMUM_PAGES - 1),
    url: d.url,
  };
}
/** Admit a Resource result once on the dedicated port.
 * @param value Open metadata, one transferable page, or close acknowledgement.
 * @returns Typed installation/metadata ownership for Scene; no geometry is decoded here.
 * @throws TypeError/RangeError for malformed result storage or metadata.
 */
export function readNativeStreamResult(value: unknown): NativeStreamResult {
  const d = captureResourceFields(
    value,
    new Set([
      'kind',
      'identity',
      'key',
      'directory',
      'pageIndex',
      'vertexBase',
      'indexBase',
      'data',
      'count',
      'rows',
      'bytes',
    ]),
    'native stream result'
  );
  if (d.kind === 'feature' && d.identity !== null && typeof d.identity === 'object') {
    return { kind: 'feature', identity: d.identity as FeatureIdentity };
  }
  if (d.kind === 'preparedBlock' && d.bytes instanceof ArrayBuffer) {
    return { kind: 'preparedBlock', bytes: d.bytes };
  }
  if (d.kind === 'preparedPages') {
    if (!Array.isArray(d.rows) || d.rows.length === 0 || d.rows.length > maximumPreparedRootsPerBatch) {
      throw new RangeError('Invalid number of transferred native detail pages.');
    }
    const rows = d.rows.map((value) => {
      const row = captureResourceFields(
        value,
        new Set(['kind', 'key', 'pageIndex', 'vertexBase', 'indexBase', 'data', 'message']),
        'native detail reply'
      );
      if (row.kind === 'pageError' && typeof row.message === 'string') {
        return { kind: 'pageError' as const, message: row.message };
      }
      if (row.kind !== 'page') {
        throw new TypeError('Invalid native detail reply.');
      }
      return _readPage(row, _key(row.key));
    });
    return { kind: 'preparedPages', rows };
  }
  const key = _key(d.key);
  if (d.kind === 'preparedCatalog') {
    return { kind: 'preparedCatalog', key, count: _integer(d.count, maximumPreparedRoots) };
  }
  if (d.kind === 'preparedRoots') {
    if (!Array.isArray(d.rows) || d.rows.length === 0 || d.rows.length > maximumPreparedRootsPerBatch) {
      throw new RangeError('Invalid number of transferred native roots.');
    }
    const rows = d.rows.map((value) => {
      const row = captureResourceFields(
        value,
        new Set(['directory', 'root', 'topology', 'routing']),
        'native prepared root'
      );
      const root = captureResourceFields(
        row.root,
        new Set(['kind', 'key', 'pageIndex', 'vertexBase', 'indexBase', 'data']),
        'prepared root page'
      );
      if (!(row.directory instanceof ArrayBuffer) || root.kind !== 'page' || root.pageIndex !== 0) {
        throw new TypeError('Invalid native prepared root transfer.');
      }
      const topology = row.topology;
      if (
        topology !== undefined &&
        !(topology instanceof Uint32Array && topology.buffer instanceof ArrayBuffer)
      ) {
        throw new TypeError('Invalid transferred GPU LOD topology.');
      }
      const directory = adoptNativeLodBinaryDirectory(row.directory);
      return {
        directory,
        root: _readPage(root, _key(root.key)),
        ...(topology === undefined ? {} : { topology: topology as Uint32Array<ArrayBuffer> }),
        ...(row.routing === undefined
          ? {}
          : { routing: _readPreparedRoutes(row.routing, directory.pages.length - 1) }),
      };
    });
    return { kind: 'preparedRoots', key, rows };
  }
  if (d.kind === 'opened') {
    return { kind: 'opened', key, directory: readNativeLodDirectory(d.directory) };
  }
  if (d.kind === 'closed') {
    return { kind: 'closed', key };
  }
  if (d.kind !== 'page') {
    throw new TypeError('Invalid native stream result.');
  }
  return _readPage(d, key);
}

function _readPreparedRoutes(value: unknown, count: number): NativePreparedPageRoutes {
  const { urls, bytes } = captureResourceFields(value, new Set(['urls', 'bytes']), 'native page routing');
  if (
    !Array.isArray(urls) ||
    urls.length !== count ||
    !urls.every((url) => typeof url === 'string') ||
    !(bytes instanceof Uint32Array && bytes.buffer instanceof ArrayBuffer) ||
    bytes.length !== count ||
    bytes.some((size) => size === 0)
  ) {
    throw new TypeError('Invalid native prepared page routing.');
  }
  return { urls, bytes: bytes as Uint32Array<ArrayBuffer> };
}

function _readPage(d: Record<string, unknown>, key: string): NativeStreamPageResult {
  return {
    kind: 'page',
    key,
    pageIndex: _integer(d.pageIndex, NATIVE_STREAM_MAXIMUM_PAGES - 1),
    vertexBase: _integer(d.vertexBase, NATIVE_RESOURCE_MAXIMUM_CLUSTERS * 256),
    indexBase: _integer(d.indexBase, NATIVE_RESOURCE_MAXIMUM_CLUSTERS * 128 * 3),
    data: readNativeGeometryData(d.data),
  };
}
