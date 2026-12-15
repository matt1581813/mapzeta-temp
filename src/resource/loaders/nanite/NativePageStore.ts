import { MzftReader } from './mztt/MzftReader.js';
import { MzttFeatureExtractor } from '../../features/fracture/MzttFeatureExtractor.js';
import { fractureTriangleMesh } from '../../features/fracture/PrimitiveFracturer.js';
import { NativeRootCatalog } from './NativeRootCatalog.js';
import { NATIVE_DETAIL_READ_LANES } from '../../../shared/nanite/NativeProfileLimits.js';
import { loadNativePreparedBlock, loadPreparedRootBatch } from './loadPreparedRootBatch.js';
import { loadNativeBlock } from './loadNativeRoot.js';
import { readNativePageInstallation } from './readNativeGeometryPages.js';
import {
  nativeLodClusterCount,
  nativeLodClusterStride,
  readNativeLodDirectory,
} from '../../../shared/nanite/NativeLodDirectory.js';
import { residentLodDirectory } from './mztt/residentLodDirectory.js';
import type { ResidentLodDirectory } from './mztt/residentLodDirectory.js';
import { readNativeLodBinaryDirectory } from '../../../shared/nanite/NativeLodBinaryDirectory.js';
import { runWorkerCpu } from '../../scheduler/workerCpuBudget.js';
import type { NativePageAddressMetadata, NativePageInstallation } from './readNativeGeometryPages.js';
import type {
  NativeLodClusterRows,
  NativeLodDirectory,
  NativeLodPage,
} from '../../../shared/nanite/NativeLodDirectory.js';
import type {
  NativeStreamRequest,
  NativeStreamReply,
  NativeStreamPageRequest,
  NativeStreamPageRead,
  NativeStreamPageResult,
} from '../../../shared/nanite/NativeStream.js';
import type { NativeGeometryData, NativeGeometryRequest } from '../../../shared/nanite/NativeGeometry.js';
import { loadMeshoptGpuBlock } from '../loadMeshoptGpuBlock.js';
import type { VerifiedMeshoptReader } from '../loadMeshoptGpuBlock.js';
import { loadEncodedMeshoptBlock } from '../../codecs/meshopt/loadMeshoptBlock.js';
import { MeshoptDecoder } from '../../codecs/meshopt/meshopt_decoder.mjs';
import type { MeshoptGpuMetadata } from '../../../shared/data/MeshoptGpuData.js';

type PreparedDetailPage = Omit<NativeStreamPageResult, 'data'> & {
  readonly data: Omit<NativeStreamPageResult['data'], 'source'> & {
    readonly source: ArrayBuffer | Uint8Array<ArrayBuffer>;
  };
};

/**
 * Recompute an already admitted MZTT root's per-cluster firstIndex and triangle total for full-cut LOD
 * installation while giving the outgoing transfer independent source and parameter buffers.
 */
export function prepareAdmittedRoot(
  data: NativeGeometryData,
  root: Pick<NativeLodPage, 'vertexBase' | 'indexBase'>
): NativePageInstallation {
  const parameters = data.parameters.slice();
  let triangles = 0;
  for (let cluster = 0; cluster < data.clusterCount; cluster++) {
    const base = cluster * 64;
    parameters[base + 24] = root.indexBase + triangles * 3;
    triangles += parameters[base + 1]!;
  }
  return {
    ...data,
    pageIndex: 0,
    vertexBase: root.vertexBase,
    indexBase: root.indexBase,
    triangleCount: triangles,
    source: data.source.slice(0),
    parameters,
  };
}

interface Entry {
  readonly lifetime: AbortController;
  readonly graphs: Map<number, NativePageAddressMetadata>;
  readonly pending: Map<number, AbortSignal>;
  readonly catalog: NativeGeometryRequest;
  readonly gpuMetadata: Map<number, MeshoptGpuMetadata>;
  meshoptReader?: VerifiedMeshoptReader;
  pages: readonly NativeLodPage[] | undefined;
  bytes: number;
}
interface PreparedCatalog {
  readonly origin: string;
  readonly byteLength: number;
  readonly lifetime: AbortController;
  readonly opened: Map<string, Entry>;
  catalog: NativeRootCatalog | undefined;
}

/** Resource-owner admission,including all retained address graphs;not GPU residency or an in-flight byte pool. */
export interface NativePageStoreOptions {
  /** Concurrent content identities;default4,maximum4096. Byte admission remains independently bounded. */
  readonly maximumResources?: number;
  /** Reserved directory bytes plus worst-case retained address graphs;default8MiB,maximum256MiB. */
  readonly maximumBytes?: number;
}
/** Resource-only bounded address metadata. It never owns GPU state or interprets prepared as GPU-resident. */
export class NativePageStore {
  private readonly _features = new MzftReader();
  private readonly _fractureExtractor = new MzttFeatureExtractor();
  private readonly _entries = new Map<string, Entry>();
  private readonly _preparedCatalogs = new Map<string, PreparedCatalog>();
  private readonly _gpuCache = new Map<MeshoptGpuMetadata, { entry: Entry; page: number; bytes: number }>();
  private _bytes = 0;
  private readonly _maximumResources: number;
  private readonly _maximumBytes: number;
  /** Admit immutable capacities before accepting any content;old small-scene defaults stay unchanged. */
  constructor(options: NativePageStoreOptions = {}) {
    const resources = options.maximumResources ?? 4;
    const bytes = options.maximumBytes ?? 8 * 1024 * 1024;
    if (
      !Number.isSafeInteger(resources) ||
      resources < 1 ||
      resources > 4096 ||
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      bytes > 256 * 1024 * 1024
    ) {
      throw new RangeError('Invalid native metadata capacity.');
    }
    this._maximumResources = resources;
    this._maximumBytes = bytes;
  }
  /** Explicit diagnostic boundary, never polled by the render loop. */
  get diagnostics() {
    let pages = 0;
    let pending = 0;
    for (const e of this._entries.values()) {
      pages += e.graphs.size + e.gpuMetadata.size;
      pending += e.pending.size;
    }
    return { entries: this._entries.size, pages, pending, reservedBytes: this._bytes };
  }

  /** Adopt a verified MZTT root and its external binary directory under this visibility generation. */
  async openMzttDetail(
    key: string,
    input: Extract<NativeStreamRequest, { action: 'open' }>,
    directory: ArrayBuffer,
    data: NativeGeometryData,
    signal: AbortSignal,
    readVerified: VerifiedMeshoptReader
  ): Promise<Extract<NativeStreamReply, { kind: 'preparedRoots' }>> {
    const gpuPages = input.geometry.gpuPages;
    if (gpuPages === undefined) {
      throw new Error('MZTT fine detail requires the GPU meshopt route profile.');
    }
    signal.throwIfAborted();
    const opened = await this._open(input, signal, directory, key);
    try {
      this._entries.get(key)!.meshoptReader = readVerified;
      const root = opened.directory.pages[0]!;
      // prepareTile already admitted every cluster, source span and reference in the Resource-owned root.
      // Switching its draw cut updates only per-cluster first indices and total triangles on owned transfer copies.
      const prepared = await runWorkerCpu(() => {
        signal.throwIfAborted();
        return prepareAdmittedRoot(data, root);
      }, 1);
      if (
        prepared.vertexCount !== root.vertexCount ||
        prepared.triangleCount !== root.triangleCount ||
        prepared.clusterCount !== nativeLodClusterCount(root.clusters) ||
        !_matchesClusterParameters(root.clusters, prepared.parameters)
      ) {
        throw new Error('MZTT root layout differs from the fine directory.');
      }
      signal.throwIfAborted();
      const { pageIndex, vertexBase, indexBase, ...installation } = prepared;
      return {
        kind: 'preparedRoots',
        key,
        rows: [
          {
            directory: directory.slice(0),
            root: {
              kind: 'page',
              key,
              pageIndex,
              vertexBase,
              indexBase,
              data: installation,
            },
            routing: {
              urls: input.geometry.details.map((detail) => detail.url),
              bytes: Uint32Array.from(input.geometry.details, (detail) => {
                const page = gpuPages[detail.pageIndex]!;
                return detail.byteLength + page.source.storedByteLength + page.metadata.byteLength;
              }),
            },
          },
        ],
      };
    } catch (error) {
      this.close(key);
      throw error;
    }
  }
  /** Execute already-admitted work inside the normal Resource job's native/server credit.
   * @param request Directory open, one requested page, or explicit close.
   * @param signal Existing job cancellation; close also aborts the entry's in-flight work.
   * @returns Metadata or a newly prepared page, never a partially successful installation.
   * @throws Actual HTTP/codec/profile/cancellation error, or explicit capacity/missing-dependency failure.
   */
  async execute(request: NativeStreamRequest, signal: AbortSignal): Promise<NativeStreamReply> {
    signal.throwIfAborted();
    if (request.action === 'close') {
      this.close(request.key);
      return { kind: 'closed', key: request.key };
    }
    if (request.action === 'closeMany') {
      for (const key of request.keys) {
        this.close(key);
      }
      return { kind: 'closed', key: request.keys[0]! };
    }
    if (request.action === 'mountPreparedRoots') {
      return this._mountPreparedRoots(request, signal);
    }
    if (request.action === 'openPreparedRoots') {
      return this._openPreparedRoots(request, signal);
    }
    if (request.action === 'releasePreparedRoots') {
      this._releasePreparedRoots(request.key, request.keep);
      return { kind: 'closed', key: request.key };
    }
    if (request.action === 'open') {
      return this._open(request, signal);
    }
    if (request.action === 'preparePages') {
      return this._readPages(request.pages, signal);
    }
    if (request.action === 'pickFeature')
      return { kind: 'feature', identity: await this._features.read(request, signal) };
    if (request.action === 'resolveFeatureTargets') {
      return { kind: 'featureTargets', results: await this._features.resolveTargets(request, signal) };
    }
    if (request.action === 'readFeaturePages') {
      return { kind: 'featurePages', pages: await this._features.readPages(request, signal) };
    }
    if (request.action === 'readFeatureBounds') {
      return { kind: 'featureBounds', bounds: await this._features.readBounds(request, signal) };
    }
    if (request.action === 'fractureMzttFeature') {
      const mountedCatalog =
        request.catalog === undefined
          ? undefined
          : this._preparedCatalogs.get(request.catalog.url)?.catalog;
      const extracted = await this._fractureExtractor.extract(request, this._features, mountedCatalog, signal);
      const pkg = await runWorkerCpu(() => {
        signal.throwIfAborted();
        return fractureTriangleMesh({
          positions: extracted.positions,
          indices: extracted.indices,
          translucent: request.translucent,
          rayOriginLocal: request.rayOriginLocal,
          rayDirLocal: request.rayDirLocal,
          impactLocal: request.impactLocal,
          impactNormalLocal: request.impactNormalLocal,
          options: request.options,
          extractMs: extracted.extractMs,
        });
      }, 1);
      return { kind: 'fracturePackage', package: pkg };
    }
    if (request.action === 'fractureRawMesh') {
      const pkg = await runWorkerCpu(() => {
        signal.throwIfAborted();
        return fractureTriangleMesh({
          positions: request.positions,
          indices: request.indices,
          translucent: request.translucent,
          rayOriginLocal: request.rayOriginLocal,
          rayDirLocal: request.rayDirLocal,
          impactLocal: request.impactLocal,
          impactNormalLocal: request.impactNormalLocal,
          options: request.options,
          extractMs: 0,
        });
      }, 1);
      return { kind: 'fracturePackage', package: pkg };
    }
    if (request.action === 'readPreparedBlock') {
      return { kind: 'preparedBlock', bytes: await loadNativePreparedBlock(request.block, signal) };
    }
    return this._page(request, signal);
  }

  /** A page batch shares the client's request credit. Eight lanes bound the in-flight native reads. */
  private async _readPages(
    pages: readonly NativeStreamPageRequest[],
    signal: AbortSignal
  ): Promise<NativeStreamReply> {
    const rows = new Array<NativeStreamPageRead>(pages.length);
    let next = 0;
    const prepare = async (): Promise<void> => {
      while (!signal.aborted && next < pages.length) {
        const index = next++;
        try {
          const prepared = await this._page(pages[index]!, signal, pages[index]!.pageIndex !== 0);
          rows[index] = await _decodePreparedDetailPage(prepared, signal);
        } catch (error) {
          rows[index] = {
            kind: 'pageError',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(NATIVE_DETAIL_READ_LANES, pages.length) }, prepare));
    signal.throwIfAborted();
    return { kind: 'preparedPages', rows };
  }

  private _page(
    request: NativeStreamPageRequest,
    signal: AbortSignal,
    borrowForDecode?: false
  ): Promise<NativeStreamPageResult>;
  private _page(
    request: NativeStreamPageRequest,
    signal: AbortSignal,
    borrowForDecode: boolean
  ): Promise<PreparedDetailPage>;
  private async _page(
    request: NativeStreamPageRequest,
    signal: AbortSignal,
    borrowForDecode = false
  ): Promise<PreparedDetailPage> {
    signal.throwIfAborted();
    const entry = this._entries.get(request.key);
    if (entry?.pages === undefined) {
      throw new Error('Native stream directory is not open.');
    }
    const page = entry.pages[request.pageIndex];
    if (page === undefined) {
      throw new RangeError('Unknown native stream page.');
    }
    const descriptor =
      request.pageIndex === 0 ? entry.catalog.root : entry.catalog.details[request.pageIndex - 1]!;
    if (descriptor.url !== request.url) {
      throw new Error('Native page transport identity mismatch.');
    }
    const previous = entry.pending.get(request.pageIndex);
    if (previous !== undefined && !previous.aborted) {
      throw new Error('Native page preparation already in flight.');
    }
    for (const dependency of entry.catalog.gpuPages === undefined ? page.dependencies : []) {
      if (!entry.graphs.has(dependency)) {
        throw new Error('Missing native reference page dependency.');
      }
    }
    // A cancelled fetch can still be unwinding reader.cancel while a real revisit is admitted.
    // Keep request identity, so its late finally cannot clear the replacement. This is once per page job, never per frame.
    const active = AbortSignal.any([signal, entry.lifetime.signal]);
    const clusterCount = nativeLodClusterCount(page.clusters);
    entry.pending.set(request.pageIndex, active);
    try {
      const gpu = entry.catalog.gpuPages?.[request.pageIndex];
      if (gpu !== undefined) {
        let metadata = entry.gpuMetadata.get(request.pageIndex);
        let source: ArrayBuffer | Uint8Array<ArrayBuffer>;
        if (metadata === undefined) {
          const loaded = await loadMeshoptGpuBlock(
            gpu,
            descriptor,
            active,
            entry.meshoptReader,
            request.pageIndex,
            borrowForDecode
          );
          metadata = loaded.metadata;
          source = loaded.source;
          if (
            metadata.role !== 0 ||
            metadata.pageIndex !== request.pageIndex ||
            metadata.vertexBase !== page.vertexBase ||
            metadata.indexBase !== page.indexBase ||
            metadata.vertexCount !== page.vertexCount ||
            metadata.triangleCount !== page.triangleCount ||
            metadata.clusterCount !== clusterCount ||
            metadata.parameters.length !== metadata.clusterCount * 64 + metadata.vertexCount ||
            metadata.encoding.mode !== 'vertex' ||
            metadata.encoding.stride !== 4
          ) {
            throw new Error('GPU native metadata differs from its directory.');
          }
          if (!_matchesClusterParameters(page.clusters, metadata.parameters)) {
            throw new Error('GPU native cluster differs from its directory.');
          }
          active.throwIfAborted();
          this._trimGpuMetadata(loaded.metadataBytes);
          if (this._bytes + loaded.metadataBytes <= this._maximumBytes) {
            this._bytes += loaded.metadataBytes;
            entry.bytes += loaded.metadataBytes;
            entry.gpuMetadata.set(request.pageIndex, metadata);
            this._gpuCache.set(metadata, { entry, page: request.pageIndex, bytes: loaded.metadataBytes });
          }
        } else {
          const cached = this._gpuCache.get(metadata)!;
          this._gpuCache.delete(metadata);
          this._gpuCache.set(metadata, cached);
          source =
            entry.meshoptReader === undefined
              ? await loadEncodedMeshoptBlock(gpu.source, active, gpu.source)
              : (
                  await loadMeshoptGpuBlock(
                    gpu,
                    descriptor,
                    active,
                    entry.meshoptReader,
                    request.pageIndex,
                    borrowForDecode
                  )
                ).source;
        }
        active.throwIfAborted();
        return {
          kind: 'page',
          key: request.key,
          pageIndex: request.pageIndex,
          vertexBase: page.vertexBase,
          indexBase: page.indexBase,
          data: {
            source,
            parameters: metadata.parameters.slice(),
            vertexCount: metadata.vertexCount,
            triangleCount: metadata.triangleCount,
            clusterCount: metadata.clusterCount,
            referenceCount: metadata.referenceCount,
            pageCount: 1,
            encoding: metadata.encoding,
          },
        };
      }
      const source = await loadNativeBlock(
        descriptor,
        active,
        request.pageIndex === 0 ? undefined : entry.catalog.details[request.pageIndex - 1]
      );
      const prepared = readNativePageInstallation(
        {
          pageIndex: request.pageIndex,
          bytes: source,
          dependencies:
            page.dependencies instanceof Uint32Array ? Array.from(page.dependencies) : page.dependencies,
        },
        entry.graphs,
        page.vertexBase,
        page.indexBase
      );
      active.throwIfAborted();
      if (
        prepared.data.clusterCount !== clusterCount ||
        prepared.data.vertexCount !== page.vertexCount ||
        prepared.data.triangleCount !== page.triangleCount
      ) {
        throw new Error('Native page disagrees with its LOD directory.');
      }
      if (!_matchesClusterParameters(page.clusters, prepared.data.parameters)) {
        throw new Error('Native cluster disagrees with its LOD directory.');
      }
      entry.graphs.set(request.pageIndex, prepared.metadata);
      const { pageIndex, vertexBase, indexBase, ...data } = prepared.data;
      return { kind: 'page', key: request.key, pageIndex, vertexBase, indexBase, data };
    } finally {
      if (entry.pending.get(request.pageIndex) === active) {
        entry.pending.delete(request.pageIndex);
      }
    }
  }
  /**
   * @param key Known sidecar content SHA, including when open's response was cancelled.
   * @returns No value; aborts native work before releasing retained metadata.
   */
  close(key: string): void {
    const entry = this._entries.get(key);
    if (entry === undefined) {
      return;
    }
    this._entries.delete(key);
    entry.lifetime.abort();
    this._bytes -= entry.bytes;
    entry.graphs.clear();
    for (const metadata of entry.gpuMetadata.values()) {
      this._gpuCache.delete(metadata);
    }
    entry.gpuMetadata.clear();
  }
  /**
   * @returns No value; called by the actual Resource Worker owner on shutdown.
   */
  destroy(): void {
    this._features.clear();
    this._fractureExtractor.clear();
    for (const key of this._preparedCatalogs.keys()) {
      this._releasePreparedRoots(key, false);
    }
    for (const key of this._entries.keys()) {
      this.close(key);
    }
  }
  /** One bounded mount per catalog identity. Discard rolls back only streams opened by this mount. */
  private async _mountPreparedRoots(
    request: Extract<NativeStreamRequest, { action: 'mountPreparedRoots' }>,
    signal: AbortSignal
  ): Promise<NativeStreamReply> {
    const { catalog: block } = request;
    const key = block.url;
    if (this._preparedCatalogs.has(key)) {
      throw new Error('Native prepared catalog is already mounted.');
    }
    this._trimGpuMetadata(block.byteLength);
    if (this._bytes + block.byteLength > this._maximumBytes) {
      throw new Error('Native prepared catalog exceeds metadata capacity.');
    }
    const mount: PreparedCatalog = {
      origin: new URL(block.url).origin,
      byteLength: block.byteLength,
      lifetime: new AbortController(),
      opened: new Map(),
      catalog: undefined,
    };
    this._preparedCatalogs.set(key, mount);
    this._bytes += mount.byteLength;
    try {
      const active = AbortSignal.any([signal, mount.lifetime.signal]);
      const bytes = await loadNativePreparedBlock(block, active);
      mount.catalog = new NativeRootCatalog(bytes, mount.origin, key);
      return { kind: 'preparedCatalog', key, count: mount.catalog.count };
    } catch (error) {
      if (this._preparedCatalogs.get(key) === mount) {
        this._releasePreparedRoots(key, false);
      }
      throw error;
    }
  }

  private _releasePreparedRoots(key: string, keep: boolean): void {
    const mount = this._preparedCatalogs.get(key);
    if (mount === undefined) {
      return;
    }
    this._preparedCatalogs.delete(key);
    mount.lifetime.abort();
    this._bytes -= mount.byteLength;
    if (!keep) {
      for (const [resource, entry] of mount.opened) {
        if (this._entries.get(resource) === entry) {
          this.close(resource);
        }
      }
    }
    mount.opened.clear();
  }

  /** Each batch owns one network job and its roots until transferred or rolled back. */
  private async _openPreparedRoots(
    request: Extract<NativeStreamRequest, { action: 'openPreparedRoots' }>,
    signal: AbortSignal
  ): Promise<NativeStreamReply> {
    const mount = this._preparedCatalogs.get(request.key);
    const catalog = mount?.catalog;
    const { batch } = request;
    if (
      mount === undefined ||
      catalog === undefined ||
      batch.first + batch.count > catalog.count ||
      new URL(batch.block.url).origin !== mount.origin
    ) {
      throw new Error('Native prepared batch requires its mounted catalog and origin.');
    }
    const active = AbortSignal.any([signal, mount.lifetime.signal]);
    const prepared = await loadPreparedRootBatch(batch, active);
    const opened = new Map<string, Entry>();
    const rows: Extract<NativeStreamReply, { kind: 'preparedRoots' }>['rows'][number][] = [];
    try {
      for (let index = 0; index < prepared.length; index++) {
        const input = catalog.read(batch.first + index);
        const row = prepared[index]!;
        if (input.geometry.gpuPages === undefined) {
          throw new Error('Native prepared roots require the GPU streaming profile.');
        }
        const result = await this._open(input, active, row.directory);
        const entry = this._entries.get(result.key)!;
        opened.set(result.key, entry);
        const root = result.directory.pages[0]!;
        if (
          row.root.vertexBase !== root.vertexBase ||
          row.root.indexBase !== root.indexBase ||
          row.root.data.source.byteLength !== root.byteLength ||
          row.root.data.vertexCount !== root.vertexCount ||
          row.root.data.triangleCount !== root.triangleCount ||
          row.root.data.clusterCount !== nativeLodClusterCount(root.clusters) ||
          !_matchesClusterParameters(root.clusters, row.root.data.parameters)
        ) {
          throw new Error('Native prepared root disagrees with its directory.');
        }
        rows.push({
          directory: row.directory,
          root: { ...row.root, key: result.key },
          ...(row.topology === undefined ? {} : { topology: row.topology }),
          ...(request.withRouting === true
            ? {
                routing: {
                  urls: input.geometry.details.map((page) => page.url),
                  bytes: Uint32Array.from(input.geometry.details, (page) => {
                    const gpu = input.geometry.gpuPages![page.pageIndex]!;
                    return page.byteLength + gpu.source.storedByteLength + gpu.metadata.byteLength;
                  }),
                },
              }
            : {}),
        });
      }
      active.throwIfAborted();
      for (const [key, entry] of opened) {
        mount.opened.set(key, entry);
      }
      return { kind: 'preparedRoots', key: request.key, rows };
    } catch (error) {
      for (const [key, entry] of opened) {
        if (this._entries.get(key) === entry) {
          this.close(key);
        }
      }
      throw error;
    }
  }

  /** Re-fetchable GPU metadata is an LRU cache, unlike the original v3 dependency graphs.
   * Full03 metadata+directories exceed256MiB; eviction must preserve streaming progress rather than fail valid pages.
   * Runs only on metadata install/open. In-flight jobs own their immutable local result independently.
   */
  private _trimGpuMetadata(required: number): void {
    while (this._bytes + required > this._maximumBytes && this._gpuCache.size !== 0) {
      const [metadata, cached] = this._gpuCache.entries().next().value!;
      this._gpuCache.delete(metadata);
      cached.entry.gpuMetadata.delete(cached.page);
      cached.entry.bytes -= cached.bytes;
      this._bytes -= cached.bytes;
    }
  }
  /**
   * @private Reserve before await; close/reopen cannot let the old asynchronous open publish into a new entry.
   */
  private _open(
    request: Extract<NativeStreamRequest, { action: 'open' }>,
    signal: AbortSignal
  ): Promise<Extract<NativeStreamReply, { kind: 'opened' }>>;
  private _open(
    request: Extract<NativeStreamRequest, { action: 'open' }>,
    signal: AbortSignal,
    preparedDirectory: ArrayBuffer
  ): Promise<{
    readonly kind: 'opened';
    readonly key: string;
    readonly directory: NativeLodDirectory<Uint32Array>;
  }>;
  private _open(
    request: Extract<NativeStreamRequest, { action: 'open' }>,
    signal: AbortSignal,
    preparedDirectory: ArrayBuffer,
    streamKey: string
  ): Promise<{
    readonly kind: 'opened';
    readonly key: string;
    readonly directory: ResidentLodDirectory;
  }>;
  private async _open(
    request: Extract<NativeStreamRequest, { action: 'open' }>,
    signal: AbortSignal,
    preparedDirectory?: ArrayBuffer,
    streamKey?: string
  ): Promise<{
    readonly kind: 'opened';
    readonly key: string;
    readonly directory: NativeLodDirectory | ResidentLodDirectory;
  }> {
    const key = streamKey ?? request.directory.url;
    if (this._entries.has(key)) {
      throw new Error('Native stream already open.');
    }
    // Transferred binary storage leaves only the copied per-page fields on this side.
    const bytesReserved = preparedDirectory?.byteLength ?? request.directory.byteLength;
    this._trimGpuMetadata(bytesReserved);
    if (this._entries.size >= this._maximumResources || this._bytes + bytesReserved > this._maximumBytes) {
      throw new Error('Native metadata capacity is full.');
    }
    const entry: Entry = {
      lifetime: new AbortController(),
      graphs: new Map(),
      pending: new Map(),
      catalog: request.geometry,
      gpuMetadata: new Map(),
      pages: undefined,
      bytes: bytesReserved,
    };
    this._entries.set(key, entry);
    this._bytes += entry.bytes;
    try {
      const active = AbortSignal.any([signal, entry.lifetime.signal]);
      const directory =
        preparedDirectory === undefined
          ? readNativeLodDirectory(
              JSON.parse(new TextDecoder().decode(await loadNativeBlock(request.directory, active)))
            )
          : streamKey === undefined
            ? readNativeLodBinaryDirectory(preparedDirectory)
            : residentLodDirectory(preparedDirectory);
      active.throwIfAborted();
      if (directory.pages.length !== request.geometry.pageCount) {
        throw new Error('Native directory/catalog page count mismatch.');
      }
      for (let i = 0; i < directory.pages.length; i++) {
        const page = directory.pages[i]!;
        const descriptor = i === 0 ? request.geometry.root : request.geometry.details[i - 1]!;
        const deps = i === 0 ? [] : request.geometry.details[i - 1]!.dependencyPageIndices;
        if (
          page.byteLength !== descriptor.byteLength ||
          page.dependencies.length !== deps.length ||
          page.dependencies.some((v, j) => v !== deps[j])
        ) {
          throw new Error('Native directory/catalog content mismatch.');
        }
      }
      // Reserve the largest retained address graphs up front, separate from bounded transient HTTP/meshopt storage.
      const graphBytes =
        request.geometry.gpuPages === undefined
          ? directory.vertexCount * 4 +
            directory.pages.reduce((n, p) => n + nativeLodClusterCount(p.clusters) * 8, 0)
          : 0;
      this._trimGpuMetadata(graphBytes);
      if (this._bytes + graphBytes > this._maximumBytes) {
        throw new Error('Native address graph capacity is full.');
      }
      this._bytes += graphBytes;
      entry.bytes += graphBytes;
      if (preparedDirectory !== undefined && streamKey === undefined) {
        // Non-MZTT opens transfer the original directory buffer, detaching it. Retain independently owned page checks.
        entry.pages = directory.pages.map((page) => ({
          ...page,
          dependencies: Array.from(page.dependencies),
          clusters: page.clusters.slice(),
        }));
      } else {
        // MZTT replies transfer a copy while the Resource cache retains the original directory backing.
        entry.pages = directory.pages;
      }
      return { kind: 'opened', key, directory };
    } catch (error) {
      if (this._entries.get(key) === entry) {
        this.close(key);
      }
      throw error;
    }
  }
}

/**
 * Decode chunked Meshopt detail geometry in Resource Worker so Scene Worker can stage it directly
 * without GPU codec readbacks. Single-page requests retain their encoded payload for GPU fallback.
 */
async function _decodePreparedDetailPage(
  page: PreparedDetailPage,
  signal: AbortSignal
): Promise<NativeStreamPageResult> {
  const { encoding } = page.data;
  if (page.pageIndex === 0 || encoding === undefined || encoding.mode !== 'vertex') {
    const raw = page.data.source;
    const source = ArrayBuffer.isView(raw) ? raw.slice().buffer : raw;
    return { ...page, data: { ...page.data, source } };
  }
  await MeshoptDecoder.ready;
  return await runWorkerCpu(() => {
    signal.throwIfAborted();
    let totalBytes = 0;
    for (const chunk of encoding.chunks) {
      totalBytes += chunk.paddedByteLength;
    }
    const decoded = new Uint8Array(totalBytes);
    const input = page.data.source;
    const buffer = ArrayBuffer.isView(input) ? input.buffer : input;
    const baseOffset = ArrayBuffer.isView(input) ? input.byteOffset : 0;
    let offset = 0;
    for (const chunk of encoding.chunks) {
      const source = new Uint8Array(buffer, baseOffset + chunk.byteOffset, chunk.storedByteLength);
      MeshoptDecoder.decodeVertexBuffer(
        decoded.subarray(offset, offset + chunk.paddedByteLength),
        chunk.paddedByteLength / encoding.stride,
        encoding.stride,
        source
      );
      offset += chunk.paddedByteLength;
    }
    const { encoding: _, ...rest } = page.data;
    return { ...page, data: { ...rest, source: decoded.buffer } };
  }, 0);
}

/** Compare the three cluster fields consumed by the existing 64-word installation ABI. */
function _matchesClusterParameters(clusters: NativeLodClusterRows, parameters: Uint32Array): boolean {
  if (clusters instanceof Uint32Array) {
    for (let row = 0, base = 0; row < clusters.length; row += nativeLodClusterStride, base += 64) {
      if (
        parameters[base] !== clusters[row] ||
        parameters[base + 1] !== clusters[row + 1] ||
        parameters[base + 29] !== clusters[row + 2]
      ) {
        return false;
      }
    }
    return true;
  }
  for (let c = 0; c < clusters.length; c++) {
    const row = clusters[c]!;
    const base = c * 64;
    if (
      parameters[base] !== row.vertices ||
      parameters[base + 1] !== row.triangles ||
      parameters[base + 29] !== row.flags
    ) {
      return false;
    }
  }
  return true;
}
