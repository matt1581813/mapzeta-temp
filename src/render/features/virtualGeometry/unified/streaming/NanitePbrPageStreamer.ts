import type { CacheBinding } from '../../../../resources/CacheByteClient.js';
import type { ResourceClient } from '../../../../resources/ResourceClient.js';
import type {
  NaniteGeometryStreamDiagnostics,
  NaniteGeometryStreamPageMeta,
  NaniteGeometryStreamPrimitiveSnapshot,
  NaniteGeometryTransferItem,
  NaniteGeometryVisMode,
} from '../../../../../shared/nanite/NanitePbrMaterial.js';
import {
  decodeCompactPageMzcp,
  type NanitePbrStreamPageSpan,
} from '../../../../../shared/nanite/NanitePbrStream.js';
import type { NanitePagePool, NanitePoolPageOwner, ResidentPageHandle } from '../NanitePagePool.js';
import type { NaniteResourceHandle, NaniteSceneTable } from '../NaniteSceneTable.js';

const MAX_CONCURRENT_PAGE_FETCHES = 6;
const EVICT_COOLDOWN_MS = 250;
const SATURATED_COOLDOWN_MS = 500;
const ERROR_COOLDOWN_MS = 1000;
const MAX_RECENT_TRANSFERS = 16;
const PBR_STREAM_PAGE_KEY_BASE = 0x4000_0000;

export interface NanitePbrPageStreamerHost {
  readonly resources: ResourceClient;
  readonly pool: NanitePagePool;
  readonly scene: NaniteSceneTable;
  readonly isClosed: () => boolean;
  readonly nextSubmissionSerial: () => number;
  readonly recordPickSlots: (pageIndex: number, clusterSlots: Uint32Array) => void;
  readonly clearPickSlots: (clusterSlots: Uint32Array) => void;
  readonly markReselectAndFeedback: () => void;
}

export interface RegisterStreamingPbrPrimitiveOptions {
  readonly modelId: number;
  readonly instanceId: number;
  readonly key?: string;
  readonly materialName?: string;
  readonly resource: NaniteResourceHandle;
  readonly pagesUrl: string;
  readonly pageSpans: readonly NanitePbrStreamPageSpan[];
  readonly clusterLodLevels?: readonly Uint8Array[];
  readonly rootPageKey: number;
  readonly rootHandle: ResidentPageHandle;
  readonly cullMode: 0 | 1 | 2;
  readonly blend: boolean;
  readonly cacheBinding?: CacheBinding;
  readonly sourceTriangles: number;
  readonly rootTriangles: number;
  readonly levelCount: number;
}

interface ResidentPbrPage {
  readonly pageKey: number;
  readonly handle: ResidentPageHandle;
  readonly byteLength: number;
  readonly installedSerial: number;
  initialPin: boolean;
}

interface PbrStreamEntry {
  readonly modelId: number;
  readonly instanceId: number;
  readonly key: string;
  readonly materialName: string;
  readonly resource: NaniteResourceHandle;
  readonly pagesUrl: string;
  readonly pageSpans: readonly NanitePbrStreamPageSpan[];
  readonly pageMeta: readonly NaniteGeometryStreamPageMeta[];
  readonly clusterLodLevels: readonly Uint8Array[] | undefined;
  readonly cullMode: 0 | 1 | 2;
  readonly blend: boolean;
  readonly cacheBinding: CacheBinding | undefined;
  readonly controller: AbortController;
  readonly pages: (ResidentPbrPage | undefined)[];
  readonly wantedMask: Uint32Array;
  readonly usedMask: Uint32Array;
  readonly hotMask: Uint32Array;
  readonly pagePriority: Uint32Array;
  readonly cooldownUntilMs: Float64Array;
  readonly inFlightPages: Set<number>;
  readonly sourceTriangles: number;
  readonly rootTriangles: number;
  readonly levelCount: number;
  readonly totalPageBytes: number;
  retired: boolean;
}

interface PendingPageDemand {
  readonly entry: PbrStreamEntry;
  readonly pageIndex: number;
  readonly priority: number;
}

/**
 * Scene-Worker on-demand streamer for multi-level `MZNP` v1 / `MZCP` v1 PBR geometry pages.
 *
 * Page 0 stays permanently pinned as the coarse fallback root. Streaming detail pages (`1..P-1`)
 * are requested via GPU projected-error feedback (`NaniteFeedback`), fetched by HTTP Range through
 * Resource Worker (`CacheByteClient` / `ResourceClient`), installed directly into `NanitePagePool`,
 * and unpinned after their first rendered epoch so `NanitePagePool`'s O(1) LRU can evict cold
 * detail pages cleanly back to parent clusters without cracks or holes.
 */
export class NanitePbrPageStreamer {
  private readonly _entriesByInstance = new Map<number, PbrStreamEntry>();
  private readonly _pageKeyToMeta = new Map<
    number,
    { readonly entry: PbrStreamEntry; readonly pageIndex: number }
  >();
  private readonly _modelRefCounts = new Map<number, number>();
  private _pendingQueue: PendingPageDemand[] = [];
  private _nextPageKey = PBR_STREAM_PAGE_KEY_BASE;
  private _activeFetches = 0;
  private _paused = false;
  private readonly _recentTransfers: NaniteGeometryTransferItem[] = [];

  private _rootPages = 0;
  private _residentPages = 0;
  private _totalPages = 0;
  private _pageLoads = 0;
  private _pageEvictions = 0;
  private _rootPageBytes = 0;
  private _residentPageBytes = 0;
  private _totalPageBytes = 0;
  private _downloadedGeometryBytes = 0;
  private _cachedPageHits = 0;
  private _networkPageFetches = 0;
  private _sourceTriangles = 0;
  private _rootTriangles = 0;
  private _destroyed = false;

  readonly pageOwner: NanitePoolPageOwner = {
    onPageEvicted: (pageKey: number) => this._handlePageEvicted(pageKey),
  };

  constructor(private readonly _host: NanitePbrPageStreamerHost) {}

  get hasStreamingPrimitives(): boolean {
    return this._entriesByInstance.size > 0;
  }

  get paused(): boolean {
    return this._paused;
  }

  setPaused(paused: boolean): void {
    if (this._destroyed || this._paused === paused) {
      return;
    }
    this._paused = paused;
    if (!paused) {
      this._host.markReselectAndFeedback();
      this._pumpQueue();
    }
  }

  /**
   * Immediately evict all resident streaming detail pages (`1..P-1`) back to Page 0 coarse roots,
   * demonstrating zero-hole parent fallback and fresh on-demand GPU feedback re-streaming.
   */
  evictAllDetailPages(): number {
    if (this._destroyed) {
      return 0;
    }
    let evicted = 0;
    const now = performance.now();
    this._pendingQueue.length = 0;
    for (const entry of this._entriesByInstance.values()) {
      if (entry.retired) {
        continue;
      }
      for (let p = 1; p < entry.pages.length; p++) {
        const page = entry.pages[p];
        if (page === undefined) {
          continue;
        }
        entry.pages[p] = undefined;
        this._pageKeyToMeta.delete(page.pageKey);
        this._host.clearPickSlots(page.handle.clusterSlots);
        this._host.scene.setPageResidency(entry.resource, p, undefined);
        if (this._host.pool.isPageAlive(page.handle)) {
          this._host.pool.releasePage(page.handle, true);
        }
        const wIdx = p >>> 5;
        const bit = (1 << (p & 31)) >>> 0;
        entry.hotMask[wIdx] = (entry.hotMask[wIdx]! & ~bit) >>> 0;
        // Brief cooldown only when paused so user immediately sees coarse Page 0; otherwise allow rapid re-stream.
        entry.cooldownUntilMs[p] = this._paused ? now + EVICT_COOLDOWN_MS : now;
        this._residentPages = Math.max(0, this._residentPages - 1);
        this._residentPageBytes = Math.max(0, this._residentPageBytes - page.byteLength);
        this._pageEvictions++;
        evicted++;
      }
    }
    if (evicted > 0) {
      this._host.markReselectAndFeedback();
    }
    return evicted;
  }

  allocatePageKey(): number {
    const key = this._nextPageKey;
    this._nextPageKey = (this._nextPageKey + 1) & 0x7fff_ffff || PBR_STREAM_PAGE_KEY_BASE;
    return key;
  }

  registerPrimitive(options: RegisterStreamingPbrPrimitiveOptions): () => void {
    if (this._destroyed) {
      throw new Error('NanitePbrPageStreamer is destroyed.');
    }
    const pageCount = options.pageSpans.length;
    const maskWords = Math.max(1, (pageCount + 31) >>> 5);
    const pages: (ResidentPbrPage | undefined)[] = new Array(pageCount);
    const rootBytes = options.pageSpans[0]?.byteLength ?? 0;
    let totalBytes = 0;
    const pageMeta: NaniteGeometryStreamPageMeta[] = new Array(pageCount);
    for (let i = 0; i < pageCount; i++) {
      const sp = options.pageSpans[i]!;
      totalBytes += sp.byteLength;
      pageMeta[i] = {
        pageIndex: sp.pageIndex,
        clusterCount: sp.clusterCount,
        triangleCount: sp.triangleCount,
        byteLength: sp.byteLength,
        lodMin: sp.lodMin,
        lodMax: sp.lodMax,
      };
    }

    pages[0] = {
      pageKey: options.rootPageKey,
      handle: options.rootHandle,
      byteLength: rootBytes,
      installedSerial: 0,
      initialPin: false,
    };

    const entry: PbrStreamEntry = {
      modelId: options.modelId,
      instanceId: options.instanceId,
      key: options.key ?? `mesh${options.instanceId}`,
      materialName: options.materialName ?? options.key ?? `mesh${options.instanceId}`,
      resource: options.resource,
      pagesUrl: options.pagesUrl,
      pageSpans: options.pageSpans,
      pageMeta,
      clusterLodLevels: options.clusterLodLevels,
      cullMode: options.cullMode,
      blend: options.blend,
      cacheBinding: options.cacheBinding,
      controller: new AbortController(),
      pages,
      wantedMask: new Uint32Array(maskWords),
      usedMask: new Uint32Array(maskWords),
      hotMask: new Uint32Array(maskWords),
      pagePriority: new Uint32Array(pageCount),
      cooldownUntilMs: new Float64Array(pageCount),
      inFlightPages: new Set<number>(),
      sourceTriangles: options.sourceTriangles,
      rootTriangles: options.rootTriangles,
      levelCount: options.levelCount,
      totalPageBytes: totalBytes,
      retired: false,
    };

    this._entriesByInstance.set(options.instanceId, entry);
    this._pageKeyToMeta.set(options.rootPageKey, { entry, pageIndex: 0 });
    this._modelRefCounts.set(options.modelId, (this._modelRefCounts.get(options.modelId) ?? 0) + 1);

    this._rootPages++;
    this._residentPages++;
    this._totalPages += pageCount;
    this._rootPageBytes += rootBytes;
    this._residentPageBytes += rootBytes;
    this._totalPageBytes += totalBytes;
    this._downloadedGeometryBytes += rootBytes;
    this._sourceTriangles += options.sourceTriangles;
    this._rootTriangles += options.rootTriangles;

    return () => this._unregisterEntry(entry);
  }

  recordPageDemand(
    instanceId: number,
    pageIndex: number,
    wanted: boolean,
    used: boolean,
    priority?: number
  ): boolean {
    const entry = this._entriesByInstance.get(instanceId);
    if (entry === undefined || entry.retired || pageIndex >= entry.pages.length) {
      return false;
    }
    const wIdx = pageIndex >>> 5;
    const bit = (1 << (pageIndex & 31)) >>> 0;
    if (wanted) {
      entry.wantedMask[wIdx] = (entry.wantedMask[wIdx]! | bit) >>> 0;
    }
    if (used) {
      entry.usedMask[wIdx] = (entry.usedMask[wIdx]! | bit) >>> 0;
    }
    const prio = (priority ?? 0) >>> 0;
    if (prio > entry.pagePriority[pageIndex]!) {
      entry.pagePriority[pageIndex] = prio;
    }
    return true;
  }

  applyFeedback(submissionSerial: number): void {
    if (this._destroyed || this._entriesByInstance.size === 0) {
      return;
    }
    const now = performance.now();
    const candidates: PendingPageDemand[] = [];

    for (const entry of this._entriesByInstance.values()) {
      if (entry.retired) {
        continue;
      }
      entry.hotMask.fill(0);
      const pageCount = entry.pages.length;
      for (let p = 0; p < pageCount; p++) {
        const wIdx = p >>> 5;
        const bit = (1 << (p & 31)) >>> 0;
        const isWanted = (entry.wantedMask[wIdx]! & bit) !== 0;
        const isUsed = (entry.usedMask[wIdx]! & bit) !== 0;
        if (isWanted || isUsed) {
          entry.hotMask[wIdx] = (entry.hotMask[wIdx]! | bit) >>> 0;
        }
        if (p === 0) {
          continue;
        }
        const resident = entry.pages[p];
        if (resident !== undefined) {
          if (isWanted || isUsed) {
            this._host.pool.touchPage(resident.handle);
          }
          if (resident.initialPin && submissionSerial >= resident.installedSerial) {
            resident.initialPin = false;
            if (this._host.pool.isPageAlive(resident.handle)) {
              // Ensure newly streamed pages get a full coldEpochAge grace window before LRU eviction.
              this._host.pool.touchPage(resident.handle);
              if (resident.handle.pinCount > 0) {
                this._host.pool.unpinPage(resident.handle);
              }
            }
          }
        } else if (
          !this._paused &&
          isWanted &&
          !entry.inFlightPages.has(p) &&
          now >= entry.cooldownUntilMs[p]!
        ) {
          candidates.push({
            entry,
            pageIndex: p,
            priority: entry.pagePriority[p]!,
          });
        }
      }
      entry.wantedMask.fill(0);
      entry.usedMask.fill(0);
      entry.pagePriority.fill(0);
    }

    candidates.sort((a, b) => b.priority - a.priority || a.pageIndex - b.pageIndex);
    this._pendingQueue = candidates;
    if (!this._paused) {
      this._pumpQueue();
    }
  }

  get diagnostics(): NaniteGeometryStreamDiagnostics {
    return this.inspectDiagnostics('lit', false);
  }

  inspectDiagnostics(visMode: NaniteGeometryVisMode, wireframe: boolean): NaniteGeometryStreamDiagnostics {
    const now = performance.now();
    let maxLevels = 0;
    const primitives: NaniteGeometryStreamPrimitiveSnapshot[] = [];
    for (const entry of this._entriesByInstance.values()) {
      if (entry.retired) {
        continue;
      }
      if (entry.levelCount > maxLevels) {
        maxLevels = entry.levelCount;
      }
      const pageCount = entry.pages.length;
      let residentCount = 0;
      let pageStates = '';
      for (let p = 0; p < pageCount; p++) {
        const wIdx = p >>> 5;
        const bit = (1 << (p & 31)) >>> 0;
        const isHot = (entry.hotMask[wIdx]! & bit) !== 0;
        if (p === 0) {
          residentCount++;
          pageStates += '4';
        } else if (entry.pages[p] !== undefined) {
          residentCount++;
          pageStates += isHot ? '2' : '3';
        } else if (entry.inFlightPages.has(p)) {
          pageStates += '1';
        } else if (now < entry.cooldownUntilMs[p]!) {
          pageStates += '5';
        } else {
          pageStates += '0';
        }
      }
      primitives.push({
        key: entry.key,
        materialName: entry.materialName,
        sourceTriangles: entry.sourceTriangles,
        rootTriangles: entry.rootTriangles,
        levelCount: entry.levelCount,
        pageCount,
        residentCount,
        pageStates,
        pageMeta: entry.pageMeta,
      });
    }

    const poolDiag = this._host.pool.diagnostics;
    return {
      streamingModels: this._modelRefCounts.size,
      streamingPrimitives: this._entriesByInstance.size,
      rootPages: this._rootPages,
      residentPages: this._residentPages,
      totalPages: this._totalPages,
      inFlightPages: this._activeFetches,
      pageLoads: this._pageLoads,
      pageEvictions: this._pageEvictions,
      rootPageBytes: this._rootPageBytes,
      residentPageBytes: this._residentPageBytes,
      totalPageBytes: this._totalPageBytes,
      downloadedGeometryBytes: this._downloadedGeometryBytes,
      cachedPageHits: this._cachedPageHits,
      networkPageFetches: this._networkPageFetches,
      sourceTriangles: this._sourceTriangles,
      rootTriangles: this._rootTriangles,
      maxLevels,
      visMode,
      wireframe,
      streamPaused: this._paused,
      poolUsedChunks: poolDiag.usedChunks,
      poolTotalChunks: poolDiag.totalChunks,
      poolUsedBytes: poolDiag.usedChunks * 16384,
      poolBackingBytes: poolDiag.backingBytes,
      primitives,
      recentTransfers: this._recentTransfers.slice(),
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._pendingQueue.length = 0;
    this._recentTransfers.length = 0;
    for (const entry of Array.from(this._entriesByInstance.values())) {
      this._unregisterEntry(entry);
    }
    this._entriesByInstance.clear();
    this._pageKeyToMeta.clear();
    this._modelRefCounts.clear();
  }

  private _recordTransfer(item: NaniteGeometryTransferItem): void {
    this._recentTransfers.unshift(item);
    if (this._recentTransfers.length > MAX_RECENT_TRANSFERS) {
      this._recentTransfers.length = MAX_RECENT_TRANSFERS;
    }
  }

  private _pumpQueue(): void {
    if (this._destroyed || this._paused || this._host.isClosed()) {
      return;
    }
    while (this._activeFetches < MAX_CONCURRENT_PAGE_FETCHES && this._pendingQueue.length > 0) {
      const next = this._pendingQueue.shift()!;
      const { entry, pageIndex } = next;
      if (entry.retired || entry.pages[pageIndex] !== undefined || entry.inFlightPages.has(pageIndex)) {
        continue;
      }
      entry.inFlightPages.add(pageIndex);
      this._activeFetches++;
      void this._fetchAndInstallPage(entry, pageIndex).finally(() => {
        entry.inFlightPages.delete(pageIndex);
        this._activeFetches = Math.max(0, this._activeFetches - 1);
        if (!this._destroyed && !this._paused && !this._host.isClosed()) {
          this._pumpQueue();
        }
      });
    }
  }

  private async _fetchAndInstallPage(entry: PbrStreamEntry, pageIndex: number): Promise<void> {
    const span = entry.pageSpans[pageIndex];
    if (span === undefined) {
      return;
    }
    const startByte = span.byteOffset;
    const endInclusive = startByte + span.byteLength - 1;
    const rangeHeader = `bytes=${startByte}-${endInclusive}`;
    const cacheKey = `${entry.pagesUrl}#${rangeHeader}`;
    const signal = entry.controller.signal;
    const t0 = performance.now();
    let fromCache = false;

    let buf: ArrayBuffer;
    try {
      if (entry.cacheBinding !== undefined) {
        const op = entry.cacheBinding.requestOperation(
          { url: entry.pagesUrl, headers: { Range: rangeHeader }, cacheKey, signal },
          15
        );
        const blob = await op.promise;
        let accepted = false;
        fromCache = entry.cacheBinding.isCacheHit?.(blob) === true;
        if (fromCache) {
          this._cachedPageHits++;
        } else {
          this._networkPageFetches++;
        }
        try {
          buf = await blob.arrayBuffer();
          entry.cacheBinding.accept(blob);
          accepted = true;
        } catch (error) {
          if (!accepted) {
            entry.cacheBinding.reject(blob);
          }
          throw error;
        } finally {
          entry.cacheBinding.release(blob);
        }
      } else {
        const op = this._host.resources.fetch(
          { url: entry.pagesUrl, headers: { Range: rangeHeader }, responseType: 'arraybuffer', signal },
          15
        );
        const res = (await op.promise) as ArrayBuffer | Blob | { readonly blob: Blob };
        this._networkPageFetches++;
        if (res instanceof ArrayBuffer) {
          buf = res;
        } else {
          const blob = res instanceof Blob ? res : res.blob;
          buf = await blob.arrayBuffer();
        }
      }
    } catch {
      if (!entry.retired && !this._destroyed) {
        entry.cooldownUntilMs[pageIndex] = performance.now() + ERROR_COOLDOWN_MS;
        this._recordTransfer({
          label: entry.materialName,
          pageIndex,
          lodMin: span.lodMin,
          lodMax: span.lodMax,
          bytes: 0,
          durationMs: Math.round(performance.now() - t0),
          fromCache,
          ok: false,
        });
      }
      return;
    }

    if (this._destroyed || this._host.isClosed() || entry.retired || signal.aborted) {
      return;
    }
    if (entry.pages[pageIndex] !== undefined) {
      return;
    }

    // Handle servers returning 200 OK full container instead of 206 Partial Content.
    if (buf.byteLength > span.byteLength && startByte + span.byteLength <= buf.byteLength) {
      buf = buf.slice(startByte, startByte + span.byteLength);
    }

    let clusters;
    try {
      const lodLevels = entry.clusterLodLevels?.[pageIndex];
      clusters = decodeCompactPageMzcp(buf, {
        cullMode: entry.cullMode,
        blend: entry.blend,
        expectedClusterCount: span.clusterCount,
        ...(lodLevels === undefined ? {} : { lodLevels }),
        pageIndex,
      });
    } catch {
      entry.cooldownUntilMs[pageIndex] = performance.now() + ERROR_COOLDOWN_MS;
      return;
    }

    const pageKey = this.allocatePageKey();
    const handle = this._host.pool.installCompactPage(this.pageOwner, pageKey, clusters);
    if (handle === undefined) {
      entry.cooldownUntilMs[pageIndex] = performance.now() + SATURATED_COOLDOWN_MS;
      return;
    }

    this._pageKeyToMeta.set(pageKey, { entry, pageIndex });
    this._host.recordPickSlots(pageIndex, handle.clusterSlots);
    this._host.scene.setPageResidency(entry.resource, pageIndex, handle.clusterSlots);

    entry.pages[pageIndex] = {
      pageKey,
      handle,
      byteLength: span.byteLength,
      installedSerial: this._host.nextSubmissionSerial(),
      initialPin: true,
    };
    const wIdx = pageIndex >>> 5;
    const bit = (1 << (pageIndex & 31)) >>> 0;
    entry.hotMask[wIdx] = (entry.hotMask[wIdx]! | bit) >>> 0;
    this._residentPages++;
    this._pageLoads++;
    this._residentPageBytes += span.byteLength;
    this._downloadedGeometryBytes += span.byteLength;
    this._recordTransfer({
      label: entry.materialName,
      pageIndex,
      lodMin: span.lodMin,
      lodMax: span.lodMax,
      bytes: span.byteLength,
      durationMs: Math.max(1, Math.round(performance.now() - t0)),
      fromCache,
      ok: true,
    });
    this._host.markReselectAndFeedback();
  }

  private _handlePageEvicted(pageKey: number): void {
    const meta = this._pageKeyToMeta.get(pageKey);
    if (meta === undefined) {
      return;
    }
    this._pageKeyToMeta.delete(pageKey);
    const { entry, pageIndex } = meta;
    if (entry.retired || pageIndex === 0) {
      return;
    }
    const existing = entry.pages[pageIndex];
    if (existing === undefined || existing.pageKey !== pageKey) {
      return;
    }
    entry.pages[pageIndex] = undefined;
    const wIdx = pageIndex >>> 5;
    const bit = (1 << (pageIndex & 31)) >>> 0;
    entry.hotMask[wIdx] = (entry.hotMask[wIdx]! & ~bit) >>> 0;
    this._host.clearPickSlots(existing.handle.clusterSlots);
    this._host.scene.setPageResidency(entry.resource, pageIndex, undefined);
    entry.cooldownUntilMs[pageIndex] = performance.now() + EVICT_COOLDOWN_MS;
    this._residentPages = Math.max(0, this._residentPages - 1);
    this._residentPageBytes = Math.max(0, this._residentPageBytes - existing.byteLength);
    this._pageEvictions++;
    this._host.markReselectAndFeedback();
  }

  private _unregisterEntry(entry: PbrStreamEntry): void {
    if (entry.retired) {
      return;
    }
    entry.retired = true;
    entry.controller.abort();
    this._entriesByInstance.delete(entry.instanceId);

    const prevCount = this._modelRefCounts.get(entry.modelId) ?? 0;
    if (prevCount <= 1) {
      this._modelRefCounts.delete(entry.modelId);
    } else {
      this._modelRefCounts.set(entry.modelId, prevCount - 1);
    }

    const rootBytes = entry.pageSpans[0]?.byteLength ?? 0;
    this._rootPages = Math.max(0, this._rootPages - 1);
    this._totalPages = Math.max(0, this._totalPages - entry.pages.length);
    this._rootPageBytes = Math.max(0, this._rootPageBytes - rootBytes);
    this._totalPageBytes = Math.max(0, this._totalPageBytes - entry.totalPageBytes);
    this._sourceTriangles = Math.max(0, this._sourceTriangles - entry.sourceTriangles);
    this._rootTriangles = Math.max(0, this._rootTriangles - entry.rootTriangles);

    for (let p = 0; p < entry.pages.length; p++) {
      const page = entry.pages[p];
      if (page === undefined) {
        continue;
      }
      entry.pages[p] = undefined;
      this._pageKeyToMeta.delete(page.pageKey);
      this._residentPages = Math.max(0, this._residentPages - 1);
      this._residentPageBytes = Math.max(0, this._residentPageBytes - page.byteLength);
      this._host.clearPickSlots(page.handle.clusterSlots);
      if (this._host.pool.isPageAlive(page.handle)) {
        this._host.pool.releasePage(page.handle, true);
      }
    }

    this._pendingQueue = this._pendingQueue.filter((item) => item.entry !== entry);

    if (this._entriesByInstance.size === 0) {
      // Reset per-session transfer counters cleanly once all streaming models unmount (e.g., asset hot-switch).
      this._pageLoads = 0;
      this._pageEvictions = 0;
      this._downloadedGeometryBytes = 0;
      this._cachedPageHits = 0;
      this._networkPageFetches = 0;
      this._recentTransfers.length = 0;
    }
  }
}
