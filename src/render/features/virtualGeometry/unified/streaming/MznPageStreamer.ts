/**
 * Unified Scene-Worker `MZN v1` geometry page streamer.
 *
 * Strictly obeys MapZeta three-thread isolation:
 *   - NEVER calls `fetch()` or decodes Meshopt/Zstd in Scene Worker.
 *   - Batches GPU-demanded pages per `MZN` asset and dispatches `resources.mzn({ action: 'fetchPages' })`
 *     over the direct `MessagePort` to Resource Worker (which performs RAM LRU + OPFS per-page cache
 *     lookup, cache-miss `HTTP 206` Range coalescing up to `128K | 256K`, decoding, and 16 KiB
 *     `ChunkBank` pre-packing).
 *   - Installs returned pre-packed pages into `NanitePagePool` under strict per-frame GPU upload
 *     budget (`<= 4 pages` or `<= 1.5 MiB` GPU chunks per frame) using coalesced `queue.writeBuffer`.
 *   - Pins `Page 0` coarse root forever, releases detail pages into O(1) LRU after initial-pin grace
 *     window, and safely rolls back DAG residency on eviction (zero holes).
 */

import type { ResourceClient, ResourceOperation } from '../../../../resources/ResourceClient.js';
import type {
  NaniteGeometryStreamDiagnostics,
  NaniteGeometryStreamPageMeta,
  NaniteGeometryStreamPrimitiveSnapshot,
  NaniteGeometryTransferItem,
  NaniteGeometryVisMode,
} from '../../../../../shared/nanite/NanitePbrMaterial.js';
import type { MznPageDirectoryEntry, MznPrepackedPage } from '../../../../../shared/nanite/MznFormat.js';
import type { MznFetchPagesResult } from '../../../../../shared/nanite/MznProtocol.js';
import { isAbortError, isPermanentHttpFailure } from '../../../../../shared/data/RequestRetryPolicy.js';
import type { NanitePagePool, NanitePoolPageOwner, ResidentPageHandle } from '../NanitePagePool.js';
import type { NaniteResourceHandle, NaniteSceneTable } from '../NaniteSceneTable.js';

const MAX_INFLIGHT_BATCHES = 18;
const MAX_PAGES_PER_BATCH = 24;
const MAX_INSTALL_PAGES_PER_FRAME = 16;
const MAX_INSTALL_GPU_BYTES_PER_FRAME = 3 * 1024 * 1024;
const MAX_INSTALL_TIME_MS_PER_FRAME = 3.5;
const BURST_INSTALL_THRESHOLD_PAGES = 32;
const BURST_INSTALL_PAGES_PER_FRAME = 32;
const BURST_INSTALL_GPU_BYTES_PER_FRAME = 6 * 1024 * 1024;
const BURST_INSTALL_TIME_MS_PER_FRAME = 5.5;
const EVICT_SUPPRESS_MS = 250;
const MAX_PAGE_FAILURES = 3;
const PAGE_RETRY_BACKOFF_BASE_MS = 1500;
const INITIAL_PIN_GRACE_FRAMES = 4;
const MAX_RECENT_TRANSFERS = 24;

export interface MznPageStreamerHost {
  readonly resources: ResourceClient;
  readonly pool: NanitePagePool;
  readonly scene: NaniteSceneTable;
  isClosed(): boolean;
  nextSubmissionSerial(): number;
  recordPickSlots(pageIndex: number, clusterSlots: Uint32Array): void;
  clearPickSlots(clusterSlots: Uint32Array): void;
  markReselectAndFeedback(): void;
}

export interface MznMeshStreamHandle {
  attachInstance(instanceId: number): void;
  getResidentDetailPages(): readonly {
    readonly localPageIndex: number;
    readonly handle: ResidentPageHandle;
  }[];
  unregister(): void;
}

export interface MznMeshStreamRegistration {
  readonly modelId: number;
  readonly assetId: string;
  readonly instanceId: number;
  readonly meshIndex: number;
  readonly key: string;
  readonly materialName: string;
  readonly resource: NaniteResourceHandle;
  readonly pages: readonly MznPageDirectoryEntry[];
  readonly rootPageKey: number;
  readonly rootHandle: ResidentPageHandle;
  readonly cullMode: 0 | 1 | 2;
  readonly blend: boolean;
  readonly coalesceTargetBytes: number;
  readonly sourceTriangles: number;
  readonly rootTriangles: number;
  readonly levelCount: number;
  readonly needsBeforePublish?: () => boolean;
  readonly beforePublishPage?: (localPageIndex: number, handle: ResidentPageHandle) => Promise<boolean>;
  readonly onPageInstalled?: (localPageIndex: number, handle: ResidentPageHandle) => void;
  readonly onPageEvicted?: (localPageIndex: number, handle: ResidentPageHandle) => void;
}

interface ResidentDetailPage {
  readonly localPageIndex: number;
  readonly globalPageId: number;
  readonly pageKey: number;
  readonly handle: ResidentPageHandle;
  readonly compressedBytes: number;
  readonly clusterCount: number;
  readonly triangleCount: number;
  initialPinUntilSerial: number;
}

interface PendingInstallItem {
  readonly meshEntry: StreamedMznMeshEntry;
  readonly page: MznPrepackedPage;
  readonly elapsedMs: number;
}

interface StreamedMznMeshEntry {
  readonly modelId: number;
  readonly assetId: string;
  readonly instanceIds: number[];
  readonly meshIndex: number;
  readonly key: string;
  readonly materialName: string;
  readonly resource: NaniteResourceHandle;
  readonly pages: readonly MznPageDirectoryEntry[];
  readonly rootPageKey: number;
  readonly rootHandle: ResidentPageHandle;
  readonly cullMode: 0 | 1 | 2;
  readonly blend: boolean;
  readonly coalesceTargetBytes: number;
  readonly sourceTriangles: number;
  readonly rootTriangles: number;
  readonly levelCount: number;
  readonly needsBeforePublish: (() => boolean) | undefined;
  readonly beforePublishPage:
    ((localPageIndex: number, handle: ResidentPageHandle) => Promise<boolean>) | undefined;
  readonly onPageInstalled: ((localPageIndex: number, handle: ResidentPageHandle) => void) | undefined;
  readonly onPageEvicted: ((localPageIndex: number, handle: ResidentPageHandle) => void) | undefined;

  readonly residentPages: Map<number, ResidentDetailPage>;
  readonly wantedMask: Uint32Array;
  readonly usedMask: Uint32Array;
  readonly pagePriority: Uint32Array;
  readonly inflightLocalPages: Set<number>;
  readonly pendingInstallLocalPages: Set<number>;
  readonly bindingLocalPages: Map<number, ResidentPageHandle>;
  readonly evictedUntilMs: Map<number, number>;
  readonly pageFailureCounts: Map<number, number>;
  readonly failedLocalPages: Set<number>;
  destroyed: boolean;
}

interface ActiveBatch {
  readonly assetId: string;
  readonly operation: ResourceOperation<unknown>;
  readonly controller: AbortController;
  readonly items: readonly {
    readonly entry: StreamedMznMeshEntry;
    readonly localPage: number;
    readonly globalPageId: number;
  }[];
  readonly startedAt: number;
}

interface QueuedBatch {
  readonly assetId: string;
  readonly items: readonly {
    readonly entry: StreamedMznMeshEntry;
    readonly localPage: number;
    readonly globalPageId: number;
  }[];
  readonly coalesceTargetBytes: number;
  readonly maxPriority: number;
  readonly assetWaveRank: number;
}

export class MznPageStreamer {
  private readonly _uniqueEntries = new Set<StreamedMznMeshEntry>();
  private readonly _entriesByInstance = new Map<number, StreamedMznMeshEntry>();
  private readonly _entriesByResourceSlot = new Map<number, StreamedMznMeshEntry[]>();
  private readonly _pageKeyToOwner = new Map<
    number,
    { readonly entry: StreamedMznMeshEntry; readonly localPage: number }
  >();
  private readonly _activeBatches = new Set<ActiveBatch>();
  private _queuedBatches: QueuedBatch[] = [];
  private readonly _pendingInstalls: PendingInstallItem[] = [];
  private readonly _pendingInitialUnpins = new Set<ResidentDetailPage>();
  private _nextPageKey = 1;
  private _paused = false;
  private _coalesceOverrideBytes: number | undefined;
  private _downloadedBytes = 0;
  private _cacheHitBytes = 0;
  private _networkPages = 0;
  private _cacheHitPages = 0;
  private _pageLoads = 0;
  private _evictedPages = 0;
  private _lastDemandSerial = 0;
  private readonly _recentTransfers: NaniteGeometryTransferItem[] = [];
  private _destroyed = false;

  readonly pageOwner: NanitePoolPageOwner;

  constructor(private readonly _host: MznPageStreamerHost) {
    this.pageOwner = {
      onPageEvicted: (pageKey: number) => this._handlePoolPageEvicted(pageKey),
    };
  }

  get paused(): boolean {
    return this._paused;
  }

  get hasStreamingMeshes(): boolean {
    return this._uniqueEntries.size > 0;
  }

  get pendingInstallCount(): number {
    return this._pendingInstalls.length;
  }

  allocatePageKey(): number {
    return this._nextPageKey++;
  }

  setPaused(paused: boolean): void {
    const next = Boolean(paused);
    if (this._paused === next) {
      return;
    }
    this._paused = next;
    if (!next) {
      this._scheduleBatches();
    }
  }

  setCoalesceTargetBytes(bytes: number | undefined): void {
    this._coalesceOverrideBytes =
      bytes !== undefined && Number.isFinite(bytes) && bytes >= 64 * 1024 ? Math.floor(bytes) : undefined;
  }

  /**
   * Immediately evict all streamed detail pages (`Pages 1..P-1`) across all registered MZN meshes,
   * rolling back cleanly to always-resident `Page 0` roots with zero holes.
   */
  evictAllDetailPages(): number {
    this._cancelAllInflight();
    this._queuedBatches.length = 0;
    this._pendingInstalls.length = 0;
    this._pendingInitialUnpins.clear();
    let evicted = 0;
    for (const entry of this._uniqueEntries) {
      entry.pendingInstallLocalPages.clear();
    entry.evictedUntilMs.clear();
    entry.pageFailureCounts.clear();
    entry.failedLocalPages.clear();
      for (const [, handle] of entry.bindingLocalPages) {
        if (this._host.pool.isPageAlive(handle)) {
          this._host.pool.releasePage(handle, true);
        }
      }
      entry.bindingLocalPages.clear();
      const pages = Array.from(entry.residentPages.values());
      for (const detail of pages) {
        this._evictDetailPage(entry, detail, true);
        evicted++;
      }
      entry.evictedUntilMs.clear();
      entry.pageFailureCounts.clear();
      entry.failedLocalPages.clear();
    }
    if (evicted > 0) {
      this._host.markReselectAndFeedback();
    }
    return evicted;
  }

  registerMesh(reg: MznMeshStreamRegistration): MznMeshStreamHandle {
    const maskWords = Math.max(1, Math.ceil(reg.pages.length / 32));
    const entry: StreamedMznMeshEntry = {
      modelId: reg.modelId,
      assetId: reg.assetId,
      instanceIds: [reg.instanceId],
      meshIndex: reg.meshIndex,
      key: reg.key,
      materialName: reg.materialName,
      resource: reg.resource,
      pages: reg.pages,
      rootPageKey: reg.rootPageKey,
      rootHandle: reg.rootHandle,
      cullMode: reg.cullMode,
      blend: reg.blend,
      coalesceTargetBytes: reg.coalesceTargetBytes,
      sourceTriangles: reg.sourceTriangles,
      rootTriangles: reg.rootTriangles,
      levelCount: reg.levelCount,
      needsBeforePublish: reg.needsBeforePublish,
      beforePublishPage: reg.beforePublishPage,
      onPageInstalled: reg.onPageInstalled,
      onPageEvicted: reg.onPageEvicted,
      residentPages: new Map(),
      wantedMask: new Uint32Array(maskWords),
      usedMask: new Uint32Array(maskWords),
      pagePriority: new Uint32Array(reg.pages.length),
      inflightLocalPages: new Set(),
      pendingInstallLocalPages: new Set(),
      bindingLocalPages: new Map(),
      evictedUntilMs: new Map(),
      pageFailureCounts: new Map(),
      failedLocalPages: new Set(),
      destroyed: false,
    };

    this._uniqueEntries.add(entry);
    this._entriesByInstance.set(reg.instanceId, entry);
    const list = this._entriesByResourceSlot.get(reg.resource.resourceSlot) ?? [];
    list.push(entry);
    this._entriesByResourceSlot.set(reg.resource.resourceSlot, list);
    this._pageKeyToOwner.set(reg.rootPageKey, { entry, localPage: 0 });

    return {
      attachInstance: (instanceId: number) => {
        if (!entry.destroyed) {
          entry.instanceIds.push(instanceId);
          this._entriesByInstance.set(instanceId, entry);
        }
      },
      getResidentDetailPages: () => {
        if (entry.destroyed || entry.residentPages.size === 0) {
          return [];
        }
        const out: { readonly localPageIndex: number; readonly handle: ResidentPageHandle }[] = [];
        for (const detail of entry.residentPages.values()) {
          out.push({ localPageIndex: detail.localPageIndex, handle: detail.handle });
        }
        return out;
      },
      unregister: () => {
        this._unregisterMesh(entry);
      },
    };
  }

  /** Record GPU demand for one `(instanceId, localPage)` pair during feedback readback. */
  recordPageDemand(
    instanceId: number,
    pageIndex: number,
    wanted: boolean,
    used: boolean,
    priority: number
  ): void {
    const entry = this._entriesByInstance.get(instanceId);
    if (entry === undefined || entry.destroyed || pageIndex >= entry.pages.length) {
      return;
    }
    const wIdx = pageIndex >>> 5;
    const bit = (1 << (pageIndex & 31)) >>> 0;
    if (wanted) {
      entry.wantedMask[wIdx] = (entry.wantedMask[wIdx]! | bit) >>> 0;
    }
    if (used) {
      entry.usedMask[wIdx] = (entry.usedMask[wIdx]! | bit) >>> 0;
    }
    const prio = priority >>> 0;
    if (prio > entry.pagePriority[pageIndex]!) {
      entry.pagePriority[pageIndex] = prio;
    }
  }

  /**
   * Release initial-pin grace locks whose GPU submission serial has retired, even when no new
   * GPU feedback readback fires (e.g. stationary camera after a streaming burst settles).
   */
  releaseExpiredInitialPins(completedSubmissionSerial: number): number {
    if (this._destroyed || this._host.isClosed() || this._pendingInitialUnpins.size === 0) {
      return 0;
    }
    const pool = this._host.pool;
    let released = 0;
    for (const detail of Array.from(this._pendingInitialUnpins)) {
      if (detail.initialPinUntilSerial > 0 && completedSubmissionSerial < detail.initialPinUntilSerial) {
        continue;
      }
      this._pendingInitialUnpins.delete(detail);
      detail.initialPinUntilSerial = 0;
      if (pool.isPageAlive(detail.handle)) {
        pool.touchPage(detail.handle);
        if (detail.handle.pinCount > 0) {
          pool.unpinPage(detail.handle);
          released++;
        }
      }
    }
    return released;
  }

  /** Apply one completed GPU feedback epoch: advance pool epoch, refresh LRU touches, release expired initial pins, schedule misses. */
  applyFeedback(submissionSerial: number): void {
    if (this._destroyed || this._host.isClosed()) {
      return;
    }
    this._lastDemandSerial = submissionSerial;
    const pool = this._host.pool;
    if (this._uniqueEntries.size > 0) {
      pool.advanceEpoch();
    }

    for (const entry of this._uniqueEntries) {
      if (entry.destroyed) {
        continue;
      }
      for (const detail of entry.residentPages.values()) {
        const p = detail.localPageIndex;
        const wIdx = p >>> 5;
        const bit = (1 << (p & 31)) >>> 0;
        const isActive = ((entry.wantedMask[wIdx]! | entry.usedMask[wIdx]!) & bit) !== 0;
        if (isActive && pool.isPageAlive(detail.handle)) {
          pool.touchPage(detail.handle);
        }
      }
    }

    this.releaseExpiredInitialPins(submissionSerial);

    if (!this._paused) {
      this._scheduleBatches();
    }

    // Clear per-epoch feedback scratch masks after scheduling.
    for (const entry of this._uniqueEntries) {
      entry.wantedMask.fill(0);
      entry.usedMask.fill(0);
      entry.pagePriority.fill(0);
    }
  }

  /**
   * Frame-budgeted GPU installation of Resource-Worker-prepacked `MZN v1` pages.
   * Called once per frame from `NaniteUnifiedRuntime.prepareFrame()` to keep frame times smooth.
   */
  drainPendingInstalls(maxPages?: number, maxGpuBytes?: number): number {
    if (this._destroyed || this._host.isClosed() || this._pendingInstalls.length === 0) {
      return 0;
    }
    const burst = this._pendingInstalls.length >= BURST_INSTALL_THRESHOLD_PAGES;
    const effectiveMaxPages =
      maxPages ?? (burst ? BURST_INSTALL_PAGES_PER_FRAME : MAX_INSTALL_PAGES_PER_FRAME);
    const effectiveMaxBytes =
      maxGpuBytes ?? (burst ? BURST_INSTALL_GPU_BYTES_PER_FRAME : MAX_INSTALL_GPU_BYTES_PER_FRAME);
    const effectiveMaxMs = burst ? BURST_INSTALL_TIME_MS_PER_FRAME : MAX_INSTALL_TIME_MS_PER_FRAME;
    const pool = this._host.pool;
    const tStart = performance.now();
    let processed = 0;
    let published = 0;
    let uploadedBytes = 0;

    while (this._pendingInstalls.length > 0 && processed < effectiveMaxPages) {
      if (processed > 0 && performance.now() - tStart >= effectiveMaxMs) {
        break;
      }
      const next = this._pendingInstalls[0]!;
      const pageGpuBytes = next.page.chunkCount * 16 * 1024;
      if (processed > 0 && uploadedBytes + pageGpuBytes > effectiveMaxBytes) {
        break;
      }
      this._pendingInstalls.shift();
      const entry = next.meshEntry;
      const localPage = next.page.localPageIndex;
      entry.pendingInstallLocalPages.delete(localPage);

      if (entry.destroyed || entry.residentPages.has(localPage) || entry.bindingLocalPages.has(localPage)) {
        continue;
      }

      const pageKey = this.allocatePageKey();
      const handle = pool.installPrepackedPage(this.pageOwner, pageKey, next.page, {
        cullMode: entry.cullMode,
        blend: entry.blend,
      });
      if (handle === undefined) {
        entry.evictedUntilMs.set(localPage, performance.now() + EVICT_SUPPRESS_MS);
        continue;
      }
      processed++;
      uploadedBytes += pageGpuBytes;

      const commitInstalledPage = (): void => {
        const detail: ResidentDetailPage = {
          localPageIndex: localPage,
          globalPageId: next.page.globalPageId,
          pageKey,
          handle,
          compressedBytes: next.page.compressedBytes,
          clusterCount: next.page.clusterCount,
          triangleCount: next.page.totalTriangles,
          initialPinUntilSerial: this._host.nextSubmissionSerial() + INITIAL_PIN_GRACE_FRAMES,
        };
        entry.residentPages.set(localPage, detail);
        this._pendingInitialUnpins.add(detail);
        this._pageKeyToOwner.set(pageKey, { entry, localPage });
        this._host.scene.setPageResidency(entry.resource, localPage, handle.clusterSlots);
        this._host.recordPickSlots(localPage, handle.clusterSlots);
        entry.onPageInstalled?.(localPage, handle);

        this._pageLoads++;
        if (next.page.fromCache) {
          this._cacheHitPages++;
        } else {
          this._networkPages++;
        }
        const pMeta = entry.pages[localPage];
        const lod = pMeta?.lodLevel ?? 0;
        this._recentTransfers.unshift({
          label: entry.materialName,
          pageIndex: localPage,
          lodMin: lod,
          lodMax: lod,
          bytes: next.page.compressedBytes,
          durationMs: Math.max(1, Math.round(next.elapsedMs)),
          fromCache: next.page.fromCache,
          ok: true,
        });
        if (this._recentTransfers.length > MAX_RECENT_TRANSFERS) {
          this._recentTransfers.length = MAX_RECENT_TRANSFERS;
        }
      };

      if (entry.beforePublishPage !== undefined && entry.needsBeforePublish?.() === true) {
        entry.bindingLocalPages.set(localPage, handle);
        void entry.beforePublishPage(localPage, handle).then(
          (ok) => {
            if (entry.bindingLocalPages.get(localPage) !== handle) {
              if (pool.isPageAlive(handle)) {
                pool.releasePage(handle, true);
              }
              return;
            }
            entry.bindingLocalPages.delete(localPage);
            if (
              !ok ||
              entry.destroyed ||
              this._destroyed ||
              this._host.isClosed() ||
              entry.residentPages.has(localPage) ||
              !pool.isPageAlive(handle)
            ) {
              if (pool.isPageAlive(handle)) {
                pool.releasePage(handle, true);
              }
              return;
            }
            commitInstalledPage();
            this._host.markReselectAndFeedback();
          },
          () => {
            if (entry.bindingLocalPages.get(localPage) === handle) {
              entry.bindingLocalPages.delete(localPage);
            }
            if (pool.isPageAlive(handle)) {
              pool.releasePage(handle, true);
            }
          }
        );
      } else {
        commitInstalledPage();
        published++;
      }
    }

    if (published > 0) {
      this._host.markReselectAndFeedback();
    }
    return processed;
  }

  inspectDiagnostics(visMode: NaniteGeometryVisMode, wireframe: boolean): NaniteGeometryStreamDiagnostics {
    const primitives: NaniteGeometryStreamPrimitiveSnapshot[] = [];
    const modelIds = new Set<number>();
    const nowMs = performance.now();
    let totalPages = 0;
    let residentPages = 0;
    let rootPages = 0;
    let inFlightPages = 0;
    let rootPageBytes = 0;
    let totalPageBytes = 0;
    let residentPageBytes = 0;
    let sourceTriangles = 0;
    let rootTriangles = 0;
    let maxLevels = 0;

    for (const entry of this._uniqueEntries) {
      if (entry.destroyed) {
        continue;
      }
      modelIds.add(entry.modelId);
      const pCount = entry.pages.length;
      const rootEntry = entry.pages[0];
      const entryRootBytes = rootEntry?.compressedBytes ?? 0;
      let entryTotalBytes = 0;
      let entryResBytes = entryRootBytes;
      let entryResPages = 1;
      const states: string[] = new Array(pCount);
      const pageMeta: NaniteGeometryStreamPageMeta[] = new Array(pCount);
      states[0] = '4'; // root-pinned

      for (let p = 0; p < pCount; p++) {
        const pm = entry.pages[p]!;
        entryTotalBytes += pm.compressedBytes;
        const detail = p > 0 ? entry.residentPages.get(p) : undefined;
        pageMeta[p] = {
          pageIndex: p,
          clusterCount: pm.clusterCount,
          triangleCount: p === 0 ? entry.rootTriangles : (detail?.triangleCount ?? pm.clusterCount * 112),
          byteLength: pm.compressedBytes,
          lodMin: pm.lodLevel,
          lodMax: pm.lodLevel,
        };
        if (p === 0) {
          continue;
        }
        if (detail !== undefined) {
          entryResPages++;
          entryResBytes += pm.compressedBytes;
          states[p] = detail.handle.pinCount > 0 ? '2' : '3';
        } else if (
          entry.inflightLocalPages.has(p) ||
          entry.pendingInstallLocalPages.has(p) ||
          entry.bindingLocalPages.has(p)
        ) {
          states[p] = '1';
        } else {
          const coolUntil = entry.evictedUntilMs.get(p);
          states[p] =
            entry.failedLocalPages.has(p) || (coolUntil !== undefined && nowMs < coolUntil) ? '5' : '0';
        }
      }

      const entryInflight =
        entry.inflightLocalPages.size + entry.pendingInstallLocalPages.size + entry.bindingLocalPages.size;
      rootPages++;
      totalPages += pCount;
      residentPages += entryResPages;
      inFlightPages += entryInflight;
      rootPageBytes += entryRootBytes;
      totalPageBytes += entryTotalBytes;
      residentPageBytes += entryResBytes;
      sourceTriangles += entry.sourceTriangles;
      rootTriangles += entry.rootTriangles;
      maxLevels = Math.max(maxLevels, entry.levelCount);

      primitives.push({
        key: entry.key,
        materialName: entry.materialName,
        sourceTriangles: entry.sourceTriangles,
        rootTriangles: entry.rootTriangles,
        levelCount: entry.levelCount,
        pageCount: pCount,
        residentCount: entryResPages,
        pageStates: states.join(''),
        pageMeta,
      });
    }

    const poolDiag = this._host.pool.diagnostics;
    return {
      streamingModels: modelIds.size,
      streamingPrimitives: primitives.length,
      rootPages,
      residentPages,
      totalPages,
      inFlightPages,
      pageLoads: this._pageLoads,
      pageEvictions: this._evictedPages,
      rootPageBytes,
      residentPageBytes,
      totalPageBytes,
      downloadedGeometryBytes: this._downloadedBytes + this._cacheHitBytes,
      cachedPageHits: this._cacheHitPages,
      networkPageFetches: this._networkPages,
      sourceTriangles,
      rootTriangles,
      maxLevels,
      visMode,
      wireframe,
      streamPaused: this._paused,
      poolUsedChunks: poolDiag.usedChunks,
      poolTotalChunks: poolDiag.totalChunks,
      poolUsedBytes: poolDiag.usedChunks * 16 * 1024,
      poolBackingBytes: poolDiag.bankCount * poolDiag.bankBytes,
      primitives,
      recentTransfers: this._recentTransfers.slice(),
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._cancelAllInflight();
    this._queuedBatches.length = 0;
    this._pendingInstalls.length = 0;
    this._pendingInitialUnpins.clear();
    for (const entry of Array.from(this._uniqueEntries)) {
      this._unregisterMesh(entry);
    }
    this._uniqueEntries.clear();
    this._entriesByInstance.clear();
    this._entriesByResourceSlot.clear();
    this._pageKeyToOwner.clear();
    this._recentTransfers.length = 0;
  }

  private _scheduleBatches(): void {
    if (this._destroyed || this._paused) {
      return;
    }
    const nowMs = performance.now();
    interface Candidate {
      readonly entry: StreamedMznMeshEntry;
      readonly localPage: number;
      readonly globalPageId: number;
      readonly packIndex: number;
      readonly byteOffset: number;
      readonly priority: number;
    }
    const candidatesByAsset = new Map<string, Candidate[]>();

    for (const entry of this._uniqueEntries) {
      if (entry.destroyed) {
        continue;
      }
      const pCount = entry.pages.length;
      for (let p = 1; p < pCount; p++) {
        const wIdx = p >>> 5;
        const bit = (1 << (p & 31)) >>> 0;
        if ((entry.wantedMask[wIdx]! & bit) === 0) {
          continue;
        }
        if (
          entry.residentPages.has(p) ||
          entry.inflightLocalPages.has(p) ||
          entry.pendingInstallLocalPages.has(p) ||
          entry.bindingLocalPages.has(p) ||
          entry.failedLocalPages.has(p)
        ) {
          continue;
        }
        const suppressUntil = entry.evictedUntilMs.get(p);
        if (suppressUntil !== undefined && nowMs < suppressUntil) {
          continue;
        }
        const meta = entry.pages[p]!;
        const list = candidatesByAsset.get(entry.assetId) ?? [];
        list.push({
          entry,
          localPage: p,
          globalPageId: meta.globalPageId,
          packIndex: meta.packIndex,
          byteOffset: meta.byteOffset,
          priority: entry.pagePriority[p] ?? 1,
        });
        candidatesByAsset.set(entry.assetId, list);
      }
    }

    // Build per-asset priority-ordered batches, then interleave globally across all assets by
    // GPU screen-space projected priority (breaking ties round-robin by per-asset wave rank) so
    // early-mounted assets never starve later assets under the global inflight cap.
    const nextQueue: QueuedBatch[] = [];
    for (const [assetId, list] of candidatesByAsset) {
      list.sort((a, b) =>
        b.priority !== a.priority
          ? b.priority - a.priority
          : a.packIndex !== b.packIndex
            ? a.packIndex - b.packIndex
            : a.byteOffset - b.byteOffset
      );

      let cursor = 0;
      let waveRank = 0;
      while (cursor < list.length) {
        const slice = list.slice(cursor, cursor + MAX_PAGES_PER_BATCH);
        cursor += slice.length;
        const coalesceTarget = this._coalesceOverrideBytes ?? slice[0]!.entry.coalesceTargetBytes;
        nextQueue.push({
          assetId,
          items: slice,
          coalesceTargetBytes: coalesceTarget,
          maxPriority: slice[0]!.priority,
          assetWaveRank: waveRank++,
        });
      }
    }

    nextQueue.sort((a, b) =>
      b.maxPriority !== a.maxPriority ? b.maxPriority - a.maxPriority : a.assetWaveRank - b.assetWaveRank
    );
    this._queuedBatches = nextQueue;
    this._dispatchFromQueue();
  }

  private _dispatchFromQueue(): void {
    if (this._destroyed || this._paused) {
      return;
    }
    const nowMs = performance.now();
    while (this._activeBatches.size < MAX_INFLIGHT_BATCHES && this._queuedBatches.length > 0) {
      const batch = this._queuedBatches.shift()!;
      const liveItems = batch.items.filter((it) => {
        if (it.entry.destroyed) {
          return false;
        }
        if (
          it.entry.residentPages.has(it.localPage) ||
          it.entry.inflightLocalPages.has(it.localPage) ||
          it.entry.pendingInstallLocalPages.has(it.localPage) ||
          it.entry.bindingLocalPages.has(it.localPage) ||
          it.entry.failedLocalPages.has(it.localPage)
        ) {
          return false;
        }
        const suppressUntil = it.entry.evictedUntilMs.get(it.localPage);
        return suppressUntil === undefined || nowMs >= suppressUntil;
      });
      if (liveItems.length > 0) {
        this._dispatchBatch(batch.assetId, liveItems, batch.coalesceTargetBytes);
      }
    }
  }

  private _dispatchBatch(
    assetId: string,
    items: readonly {
      readonly entry: StreamedMznMeshEntry;
      readonly localPage: number;
      readonly globalPageId: number;
    }[],
    coalesceTargetBytes: number
  ): void {
    const controller = new AbortController();
    const globalPageIds = items.map((it) => it.globalPageId);
    const byGlobalId = new Map(items.map((it) => [it.globalPageId, it] as const));

    for (const it of items) {
      it.entry.inflightLocalPages.add(it.localPage);
    }

    const op = this._host.resources.mzn(
      {
        action: 'fetchPages',
        assetId,
        globalPageIds,
        coalesceTargetBytes,
      },
      controller.signal,
      4
    );

    const batch: ActiveBatch = {
      assetId,
      operation: op,
      controller,
      items,
      startedAt: performance.now(),
    };
    this._activeBatches.add(batch);

    void op.promise
      .then(
        (raw) => {
          const res = raw as MznFetchPagesResult;
          const elapsedMs = performance.now() - batch.startedAt;
          this._downloadedBytes += res.networkBytes;
          this._cacheHitBytes += res.cacheHitBytes;
          for (const it of items) {
            it.entry.inflightLocalPages.delete(it.localPage);
          }
          if (this._destroyed || this._host.isClosed() || controller.signal.aborted) {
            return;
          }
          for (const page of res.pages) {
            const match = byGlobalId.get(page.globalPageId);
            if (match === undefined || match.entry.destroyed) {
              continue;
            }
            match.entry.pageFailureCounts.delete(match.localPage);
            match.entry.evictedUntilMs.delete(match.localPage);
            if (match.entry.residentPages.has(match.localPage)) {
              continue;
            }
            match.entry.pendingInstallLocalPages.add(match.localPage);
            this._pendingInstalls.push({
              meshEntry: match.entry,
              page,
              elapsedMs,
            });
          }
          if (res.failedPages !== undefined && res.failedPages.length > 0) {
            const nowMs = performance.now();
            for (const failed of res.failedPages) {
              const match = byGlobalId.get(failed.globalPageId);
              if (match !== undefined && !match.entry.destroyed) {
                this._recordPageFailure(match.entry, match.localPage, failed.permanent, elapsedMs, nowMs);
              }
            }
          }
          // Immediately install up to 1 frame budget if pages arrived cleanly; remaining drain on next prepareFrame.
          this.drainPendingInstalls();
        },
        (error) => {
          const elapsedMs = performance.now() - batch.startedAt;
          const isCancel =
            this._destroyed || this._host.isClosed() || controller.signal.aborted || isAbortError(error);
          const permanent = !isCancel && isPermanentHttpFailure(error);
          const nowMs = performance.now();
          for (const it of items) {
            it.entry.inflightLocalPages.delete(it.localPage);
            if (!isCancel && !it.entry.destroyed) {
              this._recordPageFailure(it.entry, it.localPage, permanent, elapsedMs, nowMs);
            }
          }
        }
      )
      .finally(() => {
        this._activeBatches.delete(batch);
        // Immediately refill freed inflight slot from remaining queued batches without waiting
        // for the next GPU NaniteFeedback readback epoch.
        if (!this._destroyed && !this._paused && this._queuedBatches.length > 0) {
          this._dispatchFromQueue();
        }
      });
  }

  private _recordPageFailure(
    entry: StreamedMznMeshEntry,
    localPage: number,
    permanent: boolean,
    elapsedMs: number,
    nowMs: number
  ): void {
    if (permanent) {
      entry.failedLocalPages.add(localPage);
      entry.pageFailureCounts.delete(localPage);
      entry.evictedUntilMs.delete(localPage);
    } else {
      const fails = (entry.pageFailureCounts.get(localPage) ?? 0) + 1;
      entry.pageFailureCounts.set(localPage, fails);
      if (fails >= MAX_PAGE_FAILURES) {
        entry.failedLocalPages.add(localPage);
        entry.evictedUntilMs.delete(localPage);
      } else {
        const backoffMs = PAGE_RETRY_BACKOFF_BASE_MS * 2 ** (fails - 1);
        entry.evictedUntilMs.set(localPage, nowMs + backoffMs);
      }
    }
    const pMeta = entry.pages[localPage];
    const lod = pMeta?.lodLevel ?? 0;
    this._recentTransfers.unshift({
      label: entry.materialName,
      pageIndex: localPage,
      lodMin: lod,
      lodMax: lod,
      bytes: 0,
      durationMs: Math.max(1, Math.round(elapsedMs)),
      fromCache: false,
      ok: false,
    });
    if (this._recentTransfers.length > MAX_RECENT_TRANSFERS) {
      this._recentTransfers.length = MAX_RECENT_TRANSFERS;
    }
  }

  private _handlePoolPageEvicted(pageKey: number): void {
    const ref = this._pageKeyToOwner.get(pageKey);
    if (ref === undefined) {
      return;
    }
    this._pageKeyToOwner.delete(pageKey);
    const { entry, localPage } = ref;
    if (localPage === 0 || entry.destroyed) {
      return;
    }
    const detail = entry.residentPages.get(localPage);
    if (detail === undefined || detail.pageKey !== pageKey) {
      return;
    }
    entry.residentPages.delete(localPage);
    this._pendingInitialUnpins.delete(detail);
    entry.evictedUntilMs.set(localPage, performance.now() + EVICT_SUPPRESS_MS);
    this._host.clearPickSlots(detail.handle.clusterSlots);
    if (!this._host.isClosed()) {
      this._host.scene.setPageResidency(entry.resource, localPage, undefined);
      this._host.markReselectAndFeedback();
    }
    entry.onPageEvicted?.(localPage, detail.handle);
    this._evictedPages++;
  }

  private _evictDetailPage(
    entry: StreamedMznMeshEntry,
    detail: ResidentDetailPage,
    releaseInPool: boolean
  ): void {
    entry.residentPages.delete(detail.localPageIndex);
    this._pendingInitialUnpins.delete(detail);
    this._pageKeyToOwner.delete(detail.pageKey);
    this._host.clearPickSlots(detail.handle.clusterSlots);
    if (!this._host.isClosed()) {
      this._host.scene.setPageResidency(entry.resource, detail.localPageIndex, undefined);
    }
    entry.onPageEvicted?.(detail.localPageIndex, detail.handle);
    if (releaseInPool && this._host.pool.isPageAlive(detail.handle)) {
      this._host.pool.releasePage(detail.handle, true);
    }
    this._evictedPages++;
  }

  private _cancelAllInflight(): void {
    for (const batch of Array.from(this._activeBatches)) {
      batch.controller.abort();
      batch.operation.cancel();
      for (const it of batch.items) {
        it.entry.inflightLocalPages.delete(it.localPage);
      }
    }
    this._activeBatches.clear();
  }

  private _unregisterMesh(entry: StreamedMznMeshEntry): void {
    if (entry.destroyed) {
      return;
    }
    entry.destroyed = true;
    this._uniqueEntries.delete(entry);
    for (const instanceId of entry.instanceIds) {
      this._entriesByInstance.delete(instanceId);
    }
    const resList = this._entriesByResourceSlot.get(entry.resource.resourceSlot);
    if (resList !== undefined) {
      const idx = resList.indexOf(entry);
      if (idx >= 0) {
        resList.splice(idx, 1);
      }
      if (resList.length === 0) {
        this._entriesByResourceSlot.delete(entry.resource.resourceSlot);
      }
    }

    // Remove any pending installs for this mesh.
    for (let i = this._pendingInstalls.length - 1; i >= 0; i--) {
      if (this._pendingInstalls[i]!.meshEntry === entry) {
        this._pendingInstalls.splice(i, 1);
      }
    }
    entry.pendingInstallLocalPages.clear();
    entry.evictedUntilMs.clear();
    entry.pageFailureCounts.clear();
    entry.failedLocalPages.clear();

    // Release any handles currently awaiting async feature pre-binding.
    for (const [, handle] of entry.bindingLocalPages) {
      if (this._host.pool.isPageAlive(handle)) {
        this._host.pool.releasePage(handle, true);
      }
    }
    entry.bindingLocalPages.clear();

    // Release all streamed detail pages.
    for (const detail of Array.from(entry.residentPages.values())) {
      this._evictDetailPage(entry, detail, true);
    }

    // Release always-resident Page 0 root.
    this._pageKeyToOwner.delete(entry.rootPageKey);
    this._host.clearPickSlots(entry.rootHandle.clusterSlots);
    if (this._host.pool.isPageAlive(entry.rootHandle)) {
      this._host.pool.releasePage(entry.rootHandle, true);
    }

    // Reset per-session transfer telemetry when the last streaming mesh unmounts (clean hot asset switch).
    if (this._uniqueEntries.size === 0) {
      this._downloadedBytes = 0;
      this._cacheHitBytes = 0;
      this._networkPages = 0;
      this._cacheHitPages = 0;
      this._pageLoads = 0;
      this._evictedPages = 0;
      this._recentTransfers.length = 0;
      void this._lastDemandSerial;
    }
  }
}
