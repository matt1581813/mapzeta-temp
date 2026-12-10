import { captureResourceFields } from '../data/ResourceRequest.js';
import { readNativeRootRequest } from './NativeRoot.js';
import type { NativeRootRequest } from './NativeRoot.js';
import { NATIVE_STREAM_MAXIMUM_PAGES } from './NativeProfileLimits.js';
import { readMeshoptGpuRequest, readMeshoptGpuEncoding } from '../data/MeshoptGpuData.js';
import type { MeshoptGpuRequest, MeshoptGpuEncoding } from '../data/MeshoptGpuData.js';

/** One independently meshopt-encoded detail page in the v3 HTTP Range container. Hashes cover unpadded decoded bytes. */
export interface NativeDetailRequest extends NativeRootRequest {
  readonly pageIndex: number;
  readonly paddedByteLength: number;
  readonly storedByteOffset: number;
  readonly containerByteLength: number;
  readonly dependencyPageIndices: readonly number[];
}
/** A finite page closure, not a streaming scheduler. Full cut is admitted only when every resource page is supplied. */
export interface NativeGeometryRequest {
  readonly root: NativeRootRequest;
  readonly details: readonly NativeDetailRequest[];
  readonly pageCount: number;
  readonly cut: 'root' | 'full';
  /** Explicit independently chunked GPU asset profile; absent keeps original v3 CPU codec semantics. */
  readonly gpuPages?: readonly MeshoptGpuRequest[];
}
/** GPU installation ABI: 64 u32 per cluster, followed by resolved global vertex addresses.
 * Cluster row (all offsets are absolute BYTES into source unless noted):
 * 0 vertex count; 1 native triangle count; 2 strip masks; 3 strip index data;
 * 4/5 packed previous-reference/previous-new counters for successive 32-triangle groups;
 * 6..8 position low/mid/high planes; 9 bytes per position delta;
 * 10..12 normal low/mid/high planes; 13 bytes per normal delta;
 * 14..16 signed quantized position origin; 17..19 component bit widths;
 * 20 signed precision exponent in UE centimetres; 21 octahedral normal bits;
 * 22 source reference bitmask; 23 output base vertex; 24 output base INDEX, or UINT_MAX for an unselected cluster;
 * 25 cluster reference count; 26 page reference count; 27 reference data; 28 page/cluster map;
 * 29 native leaf flags; 30 resource-local page identity; 31 page-local cluster identity;
 * 32..36 reserved; 37 start of resolved-reference table in U32 WORDS;
 * 38 installation's global base vertex (0 for fixed closures); 39..63 reserved.
 * A table entry resolves to a non-reference vertex written by the completed independent GPU pass.
 */
export interface NativeGeometryData {
  readonly source: ArrayBuffer;
  readonly parameters: Uint32Array<ArrayBuffer>;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly clusterCount: number;
  readonly referenceCount: number;
  readonly pageCount: number;
  readonly encoding?: MeshoptGpuEncoding;
}
const detailFields = new Set([
  'url',
  'byteLength',
  'storedByteLength',
  'sha256',
  'crc32',
  'pageIndex',
  'paddedByteLength',
  'storedByteOffset',
  'containerByteLength',
  'dependencyPageIndices',
]);
/** Capture a bounded root/detail closure once at its external request boundary.
 * @param value Root descriptor, sorted detail ranges, resource pageCount and fixed root/full cut.
 * @returns Immutable, same-origin work using one normal Resource admission credit, <=16 pages/8MiB decoded.
 * @throws TypeError for malformed addresses/ranges, missing dependencies, or an incomplete full cut.
 */
export function readNativeGeometryRequest(value: unknown): NativeGeometryRequest {
  return _readRequest(value, 16);
}
/** Capture a complete bounded streaming catalog,not a request to decode all of it together.
 * @param value Same-origin root and ordered detail descriptors for one static resource.
 * @returns Catalog with up to64 pages;every actual transfer still uses the original one-page ABI.
 * @throws TypeError for malformed/oversized metadata or dependency/range mismatch.
 */
export function readNativeGeometryCatalog(value: unknown): NativeGeometryRequest {
  return _readRequest(value, NATIVE_STREAM_MAXIMUM_PAGES);
}
/** @private Closure decoding and a streaming catalog share descriptor admission but have different page bounds. */
function _readRequest(value: unknown, maximumPages: number): NativeGeometryRequest {
  const raw = captureResourceFields(
    value,
    new Set(['root', 'details', 'pageCount', 'cut', 'gpuPages']),
    'native geometry'
  );
  const root = readNativeRootRequest(raw.root);
  if (
    (raw.cut !== 'root' && raw.cut !== 'full') ||
    !Number.isInteger(raw.pageCount) ||
    (raw.pageCount as number) < 1 ||
    (raw.pageCount as number) > 4096 ||
    !Array.isArray(raw.details) ||
    raw.details.length >= maximumPages
  ) {
    throw new TypeError('Invalid native geometry closure.');
  }
  const details: NativeDetailRequest[] = [];
  const available = new Set([0]);
  let bytes = root.byteLength;
  let previous = 0;
  for (const value of raw.details) {
    const d = captureResourceFields(value, detailFields, 'native detail');
    // Detail native bulks need not be dword-aligned (the sample's fixup header is 225 bytes).
    const padded = d.paddedByteLength;
    const block = readNativeRootRequest({
      url: d.url,
      byteLength: padded,
      storedByteLength: d.storedByteLength,
    });
    if (new URL(block.url).origin !== new URL(root.url).origin) {
      throw new TypeError('A native closure must share its admitted server origin.');
    }
    if (
      !Number.isSafeInteger(d.byteLength) ||
      (d.byteLength as number) < 1 ||
      (d.byteLength as number) > block.byteLength ||
      block.byteLength - (d.byteLength as number) > 3 ||
      !Number.isSafeInteger(d.pageIndex) ||
      (d.pageIndex as number) <= previous ||
      (d.pageIndex as number) >= (raw.pageCount as number) ||
      !Number.isSafeInteger(d.storedByteOffset) ||
      (d.storedByteOffset as number) < 0 ||
      !Number.isSafeInteger(d.containerByteLength) ||
      (d.containerByteLength as number) < 1 ||
      (d.storedByteOffset as number) + block.storedByteLength > (d.containerByteLength as number) ||
      !Array.isArray(d.dependencyPageIndices)
    ) {
      throw new TypeError('Invalid native detail range.');
    }
    const dependencies: number[] = [];
    for (const dependency of d.dependencyPageIndices) {
      if (!Number.isInteger(dependency) || !available.has(dependency) || dependencies.includes(dependency)) {
        throw new TypeError('Missing or invalid native page dependency.');
      }
      dependencies.push(dependency);
    }
    previous = d.pageIndex as number;
    available.add(previous);
    bytes += d.byteLength as number;
    details.push(
      Object.freeze({
        ...block,
        byteLength: d.byteLength as number,
        paddedByteLength: block.byteLength,
        pageIndex: previous,
        storedByteOffset: d.storedByteOffset as number,
        containerByteLength: d.containerByteLength as number,
        dependencyPageIndices: Object.freeze(dependencies),
      })
    );
  }
  if (bytes > 8 * 1024 * 1024) {
    throw new TypeError('Native geometry closure exceeds 8MiB.');
  }
  if (raw.cut === 'full' && available.size !== raw.pageCount) {
    throw new TypeError('Full native cut requires all resource pages.');
  }
  let gpuPages: readonly MeshoptGpuRequest[] | undefined;
  if (raw.gpuPages !== undefined) {
    if (!Array.isArray(raw.gpuPages) || raw.gpuPages.length !== raw.pageCount) {
      throw new TypeError('GPU page catalog must cover every native page.');
    }
    gpuPages = Object.freeze(raw.gpuPages.map(readMeshoptGpuRequest));
    for (const page of gpuPages) {
      if (new URL(page.source.url).origin !== new URL(root.url).origin) {
        throw new TypeError('GPU native pages must share their resource origin.');
      }
    }
  }
  return Object.freeze({
    root,
    details: Object.freeze(details),
    pageCount: raw.pageCount as number,
    cut: raw.cut,
    ...(gpuPages === undefined ? {} : { gpuPages }),
  });
}
/** Admit transferred metadata once at the direct-port boundary; do not reparse native binary in Scene.
 * @param value Resource-owned source and fixed-layout arrays plus aggregate counts.
 * @returns Checked transferred installation storage.
 * @throws TypeError for malformed typed ownership, counts or allocation bounds.
 */
export function readNativeGeometryData(value: unknown): NativeGeometryData {
  const d = captureResourceFields(
    value,
    new Set([
      'source',
      'parameters',
      'vertexCount',
      'triangleCount',
      'clusterCount',
      'referenceCount',
      'pageCount',
      'encoding',
    ]),
    'native geometry result'
  );
  for (const name of ['vertexCount', 'triangleCount', 'clusterCount', 'referenceCount', 'pageCount']) {
    if (!Number.isSafeInteger(d[name]) || (d[name] as number) < (name === 'referenceCount' ? 0 : 1)) {
      throw new TypeError('Invalid native geometry count.');
    }
  }
  if (
    !(d.source instanceof ArrayBuffer) ||
    d.source.byteLength > 8 * 1024 * 1024 ||
    !(d.parameters instanceof Uint32Array) ||
    !(d.parameters.buffer instanceof ArrayBuffer) ||
    (d.clusterCount as number) > 512 ||
    (d.vertexCount as number) > 512 * 256 ||
    (d.triangleCount as number) > 512 * 128 ||
    (d.pageCount as number) > 16 ||
    d.parameters.length !== (d.clusterCount as number) * 64 + (d.vertexCount as number)
  ) {
    throw new TypeError('Invalid native geometry transfer.');
  }
  return d.encoding === undefined
    ? (d as unknown as NativeGeometryData)
    : ({
        ...d,
        encoding: readMeshoptGpuEncoding(d.encoding, d.source.byteLength),
      } as unknown as NativeGeometryData);
}
