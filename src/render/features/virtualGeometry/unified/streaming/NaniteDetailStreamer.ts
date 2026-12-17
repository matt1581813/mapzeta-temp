import { Cartesian3 } from '@cesium/core';
import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../../gpu/buffers/GpuBufferManager.js';
import type { MeshoptGpuDecoder } from '../../../../gpu/codecs/MeshoptGpuDecoder.js';
import type { NaniteLoaderGroup } from '../../../../resources/NaniteLoaderGroup.js';
import type { ResourceClient, ResourceOperation } from '../../../../resources/ResourceClient.js';
import type {
  NativeStreamPageRequest,
  NativeStreamResult,
} from '../../../../../shared/nanite/NativeStream.js';
import type {
  NaniteBatchInstallItem,
  NaniteBatchInstallTransaction,
  NanitePagePool,
  ReservedPage,
  ResidentPageHandle,
  ResolvedVertexTarget,
} from '../NanitePagePool.js';
import { computeQuantizedClusterBoxes, type NaniteSceneTable } from '../NaniteSceneTable.js';
import type { NaniteStyleController } from '../NaniteStyleController.js';
import type { NaniteSourceStagingRing } from './NaniteSourceStagingRing.js';
import {
  ACTIVE_STYLE_DETAIL_BYTES_PER_FRAME,
  ACTIVE_STYLE_DETAIL_INSTALLS_PER_FRAME,
  ACTIVE_STYLE_DETAIL_INSTALL_MS_PER_FRAME,
  BURST_DETAIL_BYTES_PER_FRAME,
  BURST_DETAIL_INSTALLS_PER_FRAME,
  BURST_DETAIL_INSTALL_MS_PER_FRAME,
  BURST_RECOVERY_WINDOW_MS,
  EVICTED_RELOAD_COOLDOWN_MS,
  EVICTED_RESET_FORWARD_DOT,
  EVICTED_RESET_MOVE_DIST_SQ,
  MAX_DETAIL_BATCH_BYTES,
  MAX_DETAIL_FETCH_PAGES,
  MAX_DETAIL_INSTALLS_PER_FRAME,
  MAX_DETAIL_INSTALL_MS_PER_FRAME,
  PRIORITY_KEY_DEP_STRIDE,
  PRIORITY_KEY_PRIO_STRIDE,
  PRIORITY_KEY_SCORE_STRIDE,
  STEADY_DETAIL_BYTES_PER_FRAME,
  buildMeshoptInputs,
  extractPageClusterVertexStarts,
  resolveInPage,
  type ReadyDetailItem,
  type ResidentDetailPage,
  type UnifiedFineEntry,
} from './NaniteStreamingTypes.js';

interface PreparedDetailItem {
  readonly item: ReadyDetailItem;
  readonly rangeIndex: number;
  readonly reserved: ReservedPage;
  readonly pinnedDeps: ResidentDetailPage[];
}

export interface NaniteDetailStreamerHost {
  readonly backend: WebGPUBackend;
  readonly resources: ResourceClient;
  readonly pool: NanitePagePool;
  readonly scene: NaniteSceneTable;
  readonly styles: NaniteStyleController;
  readonly staging: NaniteSourceStagingRing;
  readonly activeFineEntries: ReadonlySet<UnifiedFineEntry>;
  isClosed(): boolean;
  hadSubmittedFrame(): boolean;
  getDecoder(): Promise<MeshoptGpuDecoder>;
  evictOldestOutsideEntry(): boolean;
  recordPickSlots(pageIndex: number, clusterSlots: Uint32Array): void;
  clearPickSlots(clusterSlots: Uint32Array): void;
  markReselectAndFeedback(): void;
  getCamPos(): { readonly x: number; readonly y: number; readonly z: number };
  getCamForward(): { readonly x: number; readonly y: number; readonly z: number };
}

/**
 * Coordinates GPU feedback page-demand ingestion, LRU eviction suppression, prioritized
 * detail page fetching, and frame-budgeted inline/async GPU page installation.
 */
export class NaniteDetailStreamer {
  private readonly _queuedDetailPages = new Map<UnifiedFineEntry, Set<number>>();
  private readonly _activeDetailReads = new Set<ResourceOperation<NativeStreamResult>>();
  private readonly _inflightBatchesByLoader = new Map<NaniteLoaderGroup, number>();
  private _detailFetchScheduled = false;
  private readonly _readyDetailPages: ReadyDetailItem[] = [];
  private _decodedDetailReady:
    | {
        readonly picked: readonly ReadyDetailItem[];
        readonly decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>>;
        readonly subBytes: number;
      }
    | undefined;
  private _pendingFrameDetailInstall:
    | {
        readonly tx: NaniteBatchInstallTransaction;
        readonly preparedItems: readonly PreparedDetailItem[];
        readonly decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>> | undefined;
        readonly stagingBacking: ManagedBufferBacking | undefined;
      }
    | undefined;
  private _detailDrainScheduled = false;
  private _detailDrainPromise: Promise<void> | undefined;
  private _detailInstallsThisFrame = 0;
  private _detailInstallMsThisFrame = 0;
  private _detailInstallBytesThisFrame = 0;
  private _burstUntilMs = 0;
  private _poolSaturated = false;
  private _evictedSuppressionCount = 0;
  private readonly _evictResetCamPos = new Cartesian3();
  private readonly _evictResetCamForward = new Cartesian3(0, 0, -1);
  private _evictResetCamValid = false;

  constructor(private readonly _host: NaniteDetailStreamerHost) {}

  get queuedDetailPageCount(): number {
    let total = 0;
    for (const set of this._queuedDetailPages.values()) {
      total += set.size;
    }
    return total;
  }

  get readingDetailBatchCount(): number {
    return this._activeDetailReads.size;
  }

  get readyDetailPageCount(): number {
    return this._readyDetailPages.length;
  }

  triggerBurst(nowMs: number): void {
    this._burstUntilMs = Math.max(this._burstUntilMs, nowMs + BURST_RECOVERY_WINDOW_MS);
  }

  resetPoolSaturation(): void {
    this._poolSaturated = false;
    this.clearEvictedSuppression();
  }

  onPoolSpaceFreed(): void {
    this._poolSaturated = false;
    if (this._host.pool.occupancyRatio < 0.9) {
      this.clearEvictedSuppression();
    }
  }

  checkEvictResetOnCameraMove(
    pos: { readonly x: number; readonly y: number; readonly z: number },
    dir: { readonly x: number; readonly y: number; readonly z: number }
  ): void {
    let significantViewJump = !this._evictResetCamValid;
    if (!significantViewJump) {
      const ex = pos.x - this._evictResetCamPos.x;
      const ey = pos.y - this._evictResetCamPos.y;
      const ez = pos.z - this._evictResetCamPos.z;
      const edot =
        dir.x * this._evictResetCamForward.x +
        dir.y * this._evictResetCamForward.y +
        dir.z * this._evictResetCamForward.z;
      significantViewJump =
        ex * ex + ey * ey + ez * ez > EVICTED_RESET_MOVE_DIST_SQ || edot < EVICTED_RESET_FORWARD_DOT;
    }
    if (significantViewJump) {
      this._evictResetCamPos.x = pos.x;
      this._evictResetCamPos.y = pos.y;
      this._evictResetCamPos.z = pos.z;
      this._evictResetCamForward.x = dir.x;
      this._evictResetCamForward.y = dir.y;
      this._evictResetCamForward.z = dir.z;
      this._evictResetCamValid = true;
      this._poolSaturated = false;
      this.clearEvictedSuppression();
    }
  }

  clearEvictedSuppression(): void {
    if (this._evictedSuppressionCount === 0) {
      return;
    }
    for (const entry of this._host.activeFineEntries) {
      entry.evictedUntilMs.clear();
    }
    this._evictedSuppressionCount = 0;
  }

  clearEntryEvictedSuppression(entry: UnifiedFineEntry): void {
    if (entry.evictedUntilMs.size > 0) {
      this._evictedSuppressionCount = Math.max(0, this._evictedSuppressionCount - entry.evictedUntilMs.size);
      entry.evictedUntilMs.clear();
    }
  }

  cancelQueuedEntry(entry: UnifiedFineEntry): void {
    entry.queuedPages.clear();
    this._queuedDetailPages.delete(entry);
  }

  onFineEntryReleased(entry: UnifiedFineEntry): void {
    this._queuedDetailPages.delete(entry);
    entry.queuedPages.clear();
    entry.inflightPages.clear();
    this.clearEntryEvictedSuppression(entry);
    for (let i = this._readyDetailPages.length - 1; i >= 0; i--) {
      if (this._readyDetailPages[i]!.entry === entry) {
        this._readyDetailPages.splice(i, 1);
      }
    }
  }

  applyFeedback(submissionSerial: number): void {
    this._host.pool.advanceEpoch();
    const now = performance.now();
    const occupancy = this._host.pool.occupancyRatio;
    if (occupancy < 0.85) {
      this.clearEvictedSuppression();
    }
    if (this._poolSaturated && (occupancy < 0.9 || this._host.pool.coldEvictableChunkCount() >= 64)) {
      this._poolSaturated = false;
    }
    let hasQueued = false;
    for (const entry of this._host.activeFineEntries) {
      const dir = entry.directory;
      if (entry.retired || dir === undefined) {
        continue;
      }
      const pageCount = dir.pages.length;

      // Transitively close wantedMask and usedMask over DAG dependencies in linear O(P + E) time
      // so every active page and its ancestor dependency chain is touched at most once per epoch.
      let changed = true;
      while (changed) {
        changed = false;
        for (let p = pageCount - 1; p >= 1; p--) {
          const pWord = p >>> 5;
          if (pWord >= entry.wantedMask.length) {
            continue;
          }
          const pBit = (1 << (p & 31)) >>> 0;
          const isW = (entry.wantedMask[pWord]! & pBit) !== 0;
          const isU = (entry.usedMask[pWord]! & pBit) !== 0;
          if (!isW && !isU) {
            continue;
          }
          const deps = dir.pages[p]!.dependencies;
          for (let d = 0; d < deps.length; d++) {
            const dep = deps[d]!;
            if (dep >= 1) {
              const dWord = dep >>> 5;
              const dBit = (1 << (dep & 31)) >>> 0;
              if (dWord < entry.wantedMask.length) {
                if (isW && (entry.wantedMask[dWord]! & dBit) === 0) {
                  entry.wantedMask[dWord] = (entry.wantedMask[dWord]! | dBit) >>> 0;
                  changed = true;
                }
                if (isU && (entry.usedMask[dWord]! & dBit) === 0) {
                  entry.usedMask[dWord] = (entry.usedMask[dWord]! | dBit) >>> 0;
                  changed = true;
                }
              }
            }
          }
        }
      }

      for (let p = 1; p < pageCount; p++) {
        const bit = (1 << (p & 31)) >>> 0;
        const wIdx = p >>> 5;
        const isWanted = wIdx < entry.wantedMask.length && (entry.wantedMask[wIdx]! & bit) !== 0;
        const isUsed = wIdx < entry.usedMask.length && (entry.usedMask[wIdx]! & bit) !== 0;
        const resPage = entry.pages[p];
        if (resPage !== undefined) {
          if (isWanted || isUsed) {
            this._host.pool.touchPage(resPage.handle);
          }
          if (resPage.initialPin && submissionSerial >= resPage.installedSerial) {
            resPage.initialPin = false;
            this._host.pool.unpinPage(resPage.handle);
          }
          entry.queuedPages.delete(p);
        } else if (isWanted) {
          const suppressedUntil = entry.evictedUntilMs.get(p);
          let suppressed = false;
          if (suppressedUntil !== undefined) {
            if (now < suppressedUntil || occupancy >= 0.92) {
              suppressed = true;
            } else {
              entry.evictedUntilMs.delete(p);
              this._evictedSuppressionCount = Math.max(0, this._evictedSuppressionCount - 1);
            }
          }
          if (!suppressed && !entry.inflightPages.has(p)) {
            entry.queuedPages.add(p);
          } else if (suppressed) {
            entry.queuedPages.delete(p);
          }
        } else {
          entry.queuedPages.delete(p);
          if (!entry.inflightPages.has(p) && p < entry.pagePriority.length) {
            entry.pagePriority[p] = 0;
          }
        }
      }

      entry.wantedMask.fill(0);
      entry.usedMask.fill(0);

      if (entry.queuedPages.size > 0) {
        this._queuedDetailPages.set(entry, entry.queuedPages);
        hasQueued = true;
      } else {
        this._queuedDetailPages.delete(entry);
      }
    }

    if (hasQueued && !this._detailFetchScheduled) {
      this._detailFetchScheduled = true;
      queueMicrotask(() => {
        this._detailFetchScheduled = false;
        this._scheduleDetailFetches();
      });
    }
  }

  handleDetailPageEvicted(entry: UnifiedFineEntry, pageIndex: number): void {
    const page = entry.pages[pageIndex];
    if (page !== undefined) {
      if (entry.tile.modelId !== undefined) {
        this._host.styles.onPageEvicted(entry.tile.modelId, true, entry.geometry, pageIndex, page.handle);
      }
      this._host.clearPickSlots(page.handle.clusterSlots);
      for (let i = 0; i < page.pinnedDeps.length; i++) {
        const dep = page.pinnedDeps[i]!;
        if (this._host.pool.isPageAlive(dep.handle)) {
          // Refresh newly unpinned parent dependency epoch so releasing a child never triggers
          // an immediate cascading eviction of still-needed ancestor pages at the LRU head.
          this._host.pool.touchPage(dep.handle);
          if (dep.handle.pinCount > 0) {
            this._host.pool.unpinPage(dep.handle);
          }
        }
      }
      entry.pages[pageIndex] = undefined;
    }
    if (!entry.retired && entry.resource !== undefined) {
      if (!entry.evictedUntilMs.has(pageIndex)) {
        this._evictedSuppressionCount++;
      }
      entry.evictedUntilMs.set(pageIndex, performance.now() + EVICTED_RELOAD_COOLDOWN_MS);
      if (!this._evictResetCamValid) {
        const camPos = this._host.getCamPos();
        const camFwd = this._host.getCamForward();
        this._evictResetCamPos.x = camPos.x;
        this._evictResetCamPos.y = camPos.y;
        this._evictResetCamPos.z = camPos.z;
        this._evictResetCamForward.x = camFwd.x;
        this._evictResetCamForward.y = camFwd.y;
        this._evictResetCamForward.z = camFwd.z;
        this._evictResetCamValid = true;
      }
      entry.queuedPages.delete(pageIndex);
      this._host.scene.setPageResidency(entry.resource, pageIndex, undefined);
      this._host.markReselectAndFeedback();
    }
  }

  encodeFrameDetailInstall(encoder: GPUCommandEncoder): void {
    if (this._host.isClosed() || this._pendingFrameDetailInstall !== undefined) {
      return;
    }
    const budget = this._detailFrameBudget();
    if (
      this._detailInstallsThisFrame >= budget.maxInstalls ||
      this._detailInstallMsThisFrame >= budget.maxMs
    ) {
      return;
    }
    const t0 = performance.now();

    // 1. Prefer an already GPU-decoded meshopt batch produced asynchronously, coalescing its install into the main frame encoder.
    if (this._decodedDetailReady !== undefined) {
      const ready = this._decodedDetailReady;
      this._decodedDetailReady = undefined;
      let tx: NaniteBatchInstallTransaction | undefined;
      let preparedItems: PreparedDetailItem[] = [];
      try {
        const res = this._prepareAndEncodeDetailInstall(
          encoder,
          ready.picked,
          ready.decodedBatch.buffer,
          ready.decodedBatch.ranges
        );
        tx = res.tx;
        preparedItems = res.preparedItems;
      } catch {
        ready.decodedBatch.release();
        return;
      }
      if (tx === undefined) {
        ready.decodedBatch.release();
      } else {
        this._pendingFrameDetailInstall = {
          tx,
          preparedItems,
          decodedBatch: ready.decodedBatch,
          stagingBacking: undefined,
        };
        this._detailInstallsThisFrame += preparedItems.length;
        this._detailInstallBytesThisFrame += ready.subBytes;
        this._detailInstallMsThisFrame += performance.now() - t0;
      }
      return;
    }

    // 2. Otherwise pick raw (unencoded) ready detail pages within frame budget and install directly in the main frame encoder.
    if (this._readyDetailPages.length === 0) {
      return;
    }
    const { picked, subBytes } = this._pickReadyDetailBatch(false, budget);
    if (picked.length === 0) {
      return;
    }
    const align = this._host.backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;
    const ranges: { offset: number; size: number }[] = [];
    let off = 0;
    for (const p of picked) {
      const padded = Math.max(4, Math.ceil(p.result.data.source.byteLength / 4) * 4);
      const aligned = alignBytes(off);
      ranges.push({ offset: aligned, size: padded });
      off = aligned + padded;
    }
    const staged = this._host.staging.stageBytes(off, 'nanite unified detail staging', (dst) => {
      for (let i = 0; i < picked.length; i++) {
        dst.set(new Uint8Array(picked[i]!.result.data.source), ranges[i]!.offset);
      }
    });
    if (staged === undefined) {
      return;
    }
    let tx: NaniteBatchInstallTransaction | undefined;
    let preparedItems: PreparedDetailItem[] = [];
    try {
      const res = this._prepareAndEncodeDetailInstall(encoder, picked, staged.buffer, ranges);
      tx = res.tx;
      preparedItems = res.preparedItems;
    } catch {
      if (staged.transient !== undefined) {
        this._host.backend.buffers!.releaseBacking(staged.transient);
      }
      return;
    }
    if (tx === undefined) {
      if (staged.transient !== undefined) {
        this._host.backend.buffers!.releaseBacking(staged.transient);
      }
    } else {
      this._pendingFrameDetailInstall = {
        tx,
        preparedItems,
        decodedBatch: undefined,
        stagingBacking: staged.transient,
      };
      this._detailInstallsThisFrame += preparedItems.length;
      this._detailInstallBytesThisFrame += subBytes;
      this._detailInstallMsThisFrame += performance.now() - t0;
    }
  }

  settleFrameDetailInstall(submitted: boolean): void {
    const pending = this._pendingFrameDetailInstall;
    if (pending === undefined) {
      return;
    }
    this._pendingFrameDetailInstall = undefined;
    this._finalizeDetailInstallBatch(
      submitted,
      pending.tx,
      pending.preparedItems,
      pending.decodedBatch,
      pending.stagingBacking
    );
  }

  onFrameSubmitted(): void {
    this._detailInstallsThisFrame = 0;
    this._detailInstallMsThisFrame = 0;
    this._detailInstallBytesThisFrame = 0;
    if (
      this._decodedDetailReady === undefined &&
      this._readyDetailPages.length > 0 &&
      !this._detailDrainScheduled
    ) {
      this._scheduleDetailDrain();
    }
  }

  cancelAllOnDestroy(): void {
    this.settleFrameDetailInstall(false);
    if (this._decodedDetailReady !== undefined) {
      this._decodedDetailReady.decodedBatch.release();
      this._decodedDetailReady = undefined;
    }
    for (const op of this._activeDetailReads) {
      op.cancel();
    }
    this._queuedDetailPages.clear();
    this._readyDetailPages.length = 0;
  }

  async waitDrainIdle(): Promise<void> {
    await this._detailDrainPromise;
  }

  private _scheduleDetailFetches(): void {
    if (this._host.isClosed() || this._poolSaturated || this._queuedDetailPages.size === 0) {
      return;
    }

    const byLoader = new Map<
      NaniteLoaderGroup,
      {
        readonly entry: UnifiedFineEntry;
        readonly pageIndex: number;
        readonly depsReady: boolean;
        readonly priority: number;
        readonly score: number;
        readonly request: NativeStreamPageRequest;
        readonly bytes: number;
      }[]
    >();

    for (const [entry, pages] of this._queuedDetailPages) {
      if (
        entry.retired ||
        entry.key === undefined ||
        entry.routing === undefined ||
        entry.directory === undefined
      ) {
        continue;
      }
      const loader = entry.tile.loader;
      let list = byLoader.get(loader);
      if (list === undefined) {
        list = [];
        byLoader.set(loader, list);
      }
      for (const pageIndex of pages) {
        const deps = entry.directory.pages[pageIndex]!.dependencies;
        let depsReady = true;
        for (let i = 0; i < deps.length; i++) {
          if (entry.pages[deps[i]!] === undefined) {
            depsReady = false;
            break;
          }
        }
        const routeIndex = pageIndex - 1;
        const routeUrl = entry.routing.urls[routeIndex];
        if (routeIndex < 0 || routeUrl === undefined) {
          continue;
        }
        list.push({
          entry,
          pageIndex,
          depsReady,
          priority: entry.pagePriority[pageIndex] ?? 0,
          score: entry.score,
          request: {
            action: 'page',
            key: entry.key,
            pageIndex,
            url: routeUrl,
          },
          bytes: entry.routing.bytes[routeIndex] ?? 131_072,
        });
      }
    }

    for (const [loader, items] of byLoader) {
      const cap = Math.min(8, loader.readSlots);
      const currentInflight = this._inflightBatchesByLoader.get(loader) ?? 0;
      if (currentInflight >= cap) {
        continue;
      }
      const order = new Int32Array(items.length);
      for (let i = 0; i < items.length; i++) {
        order[i] = i;
      }
      if (items.length > 1) {
        const keys = new Float64Array(items.length);
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!;
          const depsBit = item.depsReady ? 1 : 0;
          const prio = Math.min(0x00ffffff, Math.max(0, item.priority >>> 0));
          const scoreQ = Math.min(0x7fff, Math.max(0, Math.round(item.score * 16)));
          const invPage = 0x0fff - Math.min(0x0fff, Math.max(0, item.pageIndex & 0x0fff));
          keys[i] =
            depsBit * PRIORITY_KEY_DEP_STRIDE +
            prio * PRIORITY_KEY_PRIO_STRIDE +
            scoreQ * PRIORITY_KEY_SCORE_STRIDE +
            invPage;
        }
        order.sort((ia, ib) => keys[ib]! - keys[ia]!);
      }
      let cursor = 0;
      let slotsLeft = cap - currentInflight;
      while (cursor < order.length && slotsLeft > 0) {
        const batch: typeof items = [];
        let batchBytes = 0;
        const origin = new URL(items[order[cursor]!]!.request.url).origin;
        while (cursor < order.length && batch.length < MAX_DETAIL_FETCH_PAGES) {
          const item = items[order[cursor]!]!;
          if (new URL(item.request.url).origin !== origin) {
            break;
          }
          if (batch.length > 0 && batchBytes + item.bytes > MAX_DETAIL_BATCH_BYTES) {
            break;
          }
          batch.push(item);
          batchBytes += item.bytes;
          item.entry.queuedPages.delete(item.pageIndex);
          if (item.entry.queuedPages.size === 0) {
            this._queuedDetailPages.delete(item.entry);
          }
          item.entry.inflightPages.add(item.pageIndex);
          if (item.pageIndex < item.entry.pagePriority.length) {
            item.entry.pagePriority[item.pageIndex] = 0;
          }
          cursor++;
        }
        slotsLeft--;
        void this._fetchDetailBatch(loader, batch);
      }
    }
  }

  private async _fetchDetailBatch(
    loader: NaniteLoaderGroup,
    batch: readonly {
      readonly entry: UnifiedFineEntry;
      readonly pageIndex: number;
      readonly request: NativeStreamPageRequest;
    }[]
  ): Promise<void> {
    this._inflightBatchesByLoader.set(loader, (this._inflightBatchesByLoader.get(loader) ?? 0) + 1);
    const controller = new AbortController();
    let op: ResourceOperation<NativeStreamResult> | undefined;
    try {
      const release = await loader.reads.acquire(controller.signal);
      let result: NativeStreamResult;
      try {
        op = this._host.resources.requestNativeStream({
          action: 'preparePages',
          pages: batch.map((b) => b.request),
        });
        this._activeDetailReads.add(op);
        result = await op.promise;
      } finally {
        release();
      }
      if (result.kind === 'preparedPages') {
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i]!;
          const row = result.rows[i];
          if (
            !this._host.isClosed() &&
            !item.entry.retired &&
            row !== undefined &&
            row.kind === 'page' &&
            item.entry.pages[item.pageIndex] === undefined
          ) {
            this._readyDetailPages.push({ entry: item.entry, pageIndex: item.pageIndex, result: row });
          }
        }
        if (this._readyDetailPages.length > 0) {
          this._scheduleDetailDrain();
        }
      }
    } catch {
      // Retired/canceled batch drops cleanly.
    } finally {
      if (op !== undefined) {
        this._activeDetailReads.delete(op);
      }
      for (const item of batch) {
        item.entry.inflightPages.delete(item.pageIndex);
      }
      const rem = (this._inflightBatchesByLoader.get(loader) ?? 1) - 1;
      if (rem <= 0) {
        this._inflightBatchesByLoader.delete(loader);
      } else {
        this._inflightBatchesByLoader.set(loader, rem);
      }
      if (!this._host.isClosed() && this._queuedDetailPages.size > 0 && !this._detailFetchScheduled) {
        this._detailFetchScheduled = true;
        queueMicrotask(() => {
          this._detailFetchScheduled = false;
          this._scheduleDetailFetches();
        });
      }
    }
  }

  private _detailFrameBudget(): {
    readonly maxInstalls: number;
    readonly maxMs: number;
    readonly maxBytes: number;
  } {
    if (this._host.hadSubmittedFrame() && this._host.styles.hasActiveFeatureTransforms) {
      return {
        maxInstalls: ACTIVE_STYLE_DETAIL_INSTALLS_PER_FRAME,
        maxMs: ACTIVE_STYLE_DETAIL_INSTALL_MS_PER_FRAME,
        maxBytes: ACTIVE_STYLE_DETAIL_BYTES_PER_FRAME,
      };
    }
    const burst = performance.now() < this._burstUntilMs;
    return {
      maxInstalls: burst ? BURST_DETAIL_INSTALLS_PER_FRAME : MAX_DETAIL_INSTALLS_PER_FRAME,
      maxMs: burst ? BURST_DETAIL_INSTALL_MS_PER_FRAME : MAX_DETAIL_INSTALL_MS_PER_FRAME,
      maxBytes: burst ? BURST_DETAIL_BYTES_PER_FRAME : STEADY_DETAIL_BYTES_PER_FRAME,
    };
  }

  private _pickReadyDetailBatch(
    wantEncoded: boolean,
    budget: { readonly maxInstalls: number; readonly maxBytes: number }
  ): { readonly picked: ReadyDetailItem[]; readonly subBytes: number } {
    const picked: ReadyDetailItem[] = [];
    const usedEntries = new Set<UnifiedFineEntry>();
    const deferred: ReadyDetailItem[] = [];
    let subBytes = 0;

    const align = this._host.backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

    for (let i = 0; i < this._readyDetailPages.length; i++) {
      const item = this._readyDetailPages[i]!;
      if (
        item.entry.retired ||
        item.entry.pages[item.pageIndex] !== undefined ||
        item.entry.directory === undefined
      ) {
        continue;
      }
      const deps = item.entry.directory.pages[item.pageIndex]!.dependencies;
      let depsReady = true;
      for (let d = 0; d < deps.length; d++) {
        if (item.entry.pages[deps[d]!] === undefined) {
          depsReady = false;
          break;
        }
      }
      const sameEnc = (item.result.data.encoding !== undefined) === wantEncoded;
      const stepBytes = alignBytes(Math.max(4, Math.ceil(item.result.data.source.byteLength / 4) * 4));
      const isFirstOfFrame = this._detailInstallBytesThisFrame === 0 && picked.length === 0;
      if (
        depsReady &&
        sameEnc &&
        !usedEntries.has(item.entry) &&
        this._detailInstallsThisFrame + picked.length < budget.maxInstalls &&
        (isFirstOfFrame ||
          (this._detailInstallBytesThisFrame + subBytes + stepBytes <= budget.maxBytes &&
            subBytes + stepBytes <= MAX_DETAIL_BATCH_BYTES))
      ) {
        usedEntries.add(item.entry);
        picked.push(item);
        subBytes += stepBytes;
      } else {
        deferred.push(item);
      }
    }

    this._readyDetailPages.length = 0;
    this._readyDetailPages.push(...deferred);
    return { picked, subBytes };
  }

  private _prepareAndEncodeDetailInstall(
    encoder: GPUCommandEncoder,
    picked: readonly ReadyDetailItem[],
    sourceBuffer: GPUBuffer,
    ranges: readonly { readonly offset: number; readonly size: number }[]
  ): {
    readonly tx: NaniteBatchInstallTransaction | undefined;
    readonly preparedItems: PreparedDetailItem[];
  } {
    const preparedItems: PreparedDetailItem[] = [];
    for (let i = 0; i < picked.length; i++) {
      const item = picked[i]!;
      if (
        item.entry.retired ||
        item.entry.directory === undefined ||
        item.entry.pages[item.pageIndex] !== undefined
      ) {
        continue;
      }
      const dir = item.entry.directory;
      const deps = dir.pages[item.pageIndex]!.dependencies;
      const pinnedDeps: ResidentDetailPage[] = [];
      let depsMissing = false;
      for (let d = 0; d < deps.length; d++) {
        const depPage = item.entry.pages[deps[d]!];
        if (depPage === undefined) {
          depsMissing = true;
          break;
        }
        this._host.pool.pinPage(depPage.handle);
        pinnedDeps.push(depPage);
      }
      if (depsMissing) {
        for (const dep of pinnedDeps) {
          this._host.pool.unpinPage(dep.handle);
        }
        continue;
      }

      const pageInfo = dir.pages[item.pageIndex]!;
      const boxes = computeQuantizedClusterBoxes(item.result.data, dir, item.pageIndex);
      let reserved = this._host.pool.planAndReservePage(
        item.entry.pageOwner,
        item.pageIndex,
        item.result.data,
        pageInfo.vertexBase,
        { clusterBounds: boxes, cullMode: 0, blend: false }
      );
      if (reserved === undefined && this._host.evictOldestOutsideEntry()) {
        reserved = this._host.pool.planAndReservePage(
          item.entry.pageOwner,
          item.pageIndex,
          item.result.data,
          pageInfo.vertexBase,
          { clusterBounds: boxes, cullMode: 0, blend: false }
        );
      }
      if (reserved === undefined) {
        this._poolSaturated = true;
        this._readyDetailPages.length = 0;
        for (const qSet of this._queuedDetailPages.values()) {
          qSet.clear();
        }
        this._queuedDetailPages.clear();
        for (const dep of pinnedDeps) {
          if (this._host.pool.isPageAlive(dep.handle) && dep.handle.pinCount > 0) {
            this._host.pool.unpinPage(dep.handle);
          }
        }
        break;
      }
      preparedItems.push({ item, rangeIndex: i, reserved, pinnedDeps });
    }

    if (preparedItems.length === 0) {
      return { tx: undefined, preparedItems };
    }

    const installItems: NaniteBatchInstallItem[] = [];
    for (const prep of preparedItems) {
      const { item, rangeIndex, reserved } = prep;
      const dir = item.entry.directory!;
      const directDeps = dir.pages[item.pageIndex]!.dependencies;
      const resolveRef = (logicalVertex: number): ResolvedVertexTarget | undefined => {
        for (let d = 0; d < directDeps.length; d++) {
          const depPage = item.entry.pages[directDeps[d]!];
          if (depPage !== undefined) {
            const target = resolveInPage(depPage, dir.pages[directDeps[d]!]!, logicalVertex);
            if (target !== undefined) {
              return target;
            }
          }
        }
        for (let p = 0; p < item.entry.pages.length; p++) {
          const depPage = item.entry.pages[p];
          if (depPage !== undefined) {
            const target = resolveInPage(depPage, dir.pages[p]!, logicalVertex);
            if (target !== undefined) {
              return target;
            }
          }
        }
        return undefined;
      };

      installItems.push({
        reserved,
        sourceBinding: {
          buffer: sourceBuffer,
          offset: ranges[rangeIndex]!.offset,
          size: ranges[rangeIndex]!.size,
        },
        rawParameters: item.result.data.parameters,
        resolveExternalRef: resolveRef,
      });
    }

    try {
      const tx = this._host.pool.encodeInstallBatch(encoder, installItems);
      return { tx, preparedItems };
    } catch (error) {
      for (const { reserved, pinnedDeps } of preparedItems) {
        this._host.pool.releaseReservation(reserved);
        for (const dep of pinnedDeps) {
          if (dep.handle.pinCount > 0) {
            this._host.pool.unpinPage(dep.handle);
          }
        }
      }
      throw error;
    }
  }

  private _scheduleDetailDrain(): void {
    if (this._detailDrainScheduled || this._host.isClosed()) {
      return;
    }
    if (this._host.hadSubmittedFrame()) {
      if (this._decodedDetailReady !== undefined) {
        return;
      }
      let hasEncoded = false;
      for (let i = 0; i < this._readyDetailPages.length; i++) {
        if (this._readyDetailPages[i]!.result.data.encoding !== undefined) {
          hasEncoded = true;
          break;
        }
      }
      if (!hasEncoded) {
        return;
      }
    }
    this._detailDrainScheduled = true;
    queueMicrotask(() => {
      this._detailDrainScheduled = false;
      this._detailDrainPromise ??= this._drainDetailInstalls().finally(() => {
        this._detailDrainPromise = undefined;
      });
    });
  }

  private async _drainDetailInstalls(): Promise<void> {
    if (this._host.isClosed()) {
      return;
    }
    const budget = this._detailFrameBudget();
    while (
      !this._host.isClosed() &&
      this._readyDetailPages.length > 0 &&
      this._detailInstallsThisFrame < budget.maxInstalls &&
      this._detailInstallMsThisFrame < budget.maxMs &&
      (this._detailInstallBytesThisFrame === 0 || this._detailInstallBytesThisFrame < budget.maxBytes)
    ) {
      if (this._host.hadSubmittedFrame()) {
        if (this._decodedDetailReady !== undefined) {
          break;
        }
        const { picked, subBytes } = this._pickReadyDetailBatch(true, budget);
        if (picked.length === 0) {
          break;
        }
        const t0 = performance.now();
        const decoder = await this._host.getDecoder();
        if (this._host.isClosed()) {
          break;
        }
        const decodedBatch = await decoder.decodeBlocks(picked.map((p) => buildMeshoptInputs(p.result.data)));
        if (this._host.isClosed()) {
          decodedBatch.release();
          break;
        }
        this._decodedDetailReady = { picked, decodedBatch, subBytes };
        this._detailInstallMsThisFrame += performance.now() - t0;
        break;
      }

      const wantEncoded = this._readyDetailPages[0]!.result.data.encoding !== undefined;
      const { picked, subBytes } = this._pickReadyDetailBatch(wantEncoded, budget);
      if (picked.length === 0) {
        break;
      }

      const t0 = performance.now();
      await this._installDetailSubBatch(picked, wantEncoded);
      this._detailInstallMsThisFrame += performance.now() - t0;
      this._detailInstallsThisFrame += picked.length;
      this._detailInstallBytesThisFrame += subBytes;
    }
  }

  private async _installDetailSubBatch(picked: readonly ReadyDetailItem[], encoded: boolean): Promise<void> {
    const align = this._host.backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

    let decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>> | undefined;
    let stagingBacking: ManagedBufferBacking | undefined;
    let sourceBuffer: GPUBuffer;
    const ranges: { offset: number; size: number }[] = [];
    let preparedItems: PreparedDetailItem[] = [];
    let tx: NaniteBatchInstallTransaction | undefined;
    let accepted = false;

    try {
      if (encoded) {
        const decoder = await this._host.getDecoder();
        if (this._host.isClosed()) {
          return;
        }
        decodedBatch = await decoder.decodeBlocks(picked.map((p) => buildMeshoptInputs(p.result.data)));
        sourceBuffer = decodedBatch.buffer;
        for (const r of decodedBatch.ranges) {
          ranges.push(r);
        }
      } else {
        let off = 0;
        for (const p of picked) {
          const padded = Math.max(4, Math.ceil(p.result.data.source.byteLength / 4) * 4);
          const aligned = alignBytes(off);
          ranges.push({ offset: aligned, size: padded });
          off = aligned + padded;
        }
        const staged = this._host.staging.stageBytes(off, 'nanite unified detail staging', (dst) => {
          for (let i = 0; i < picked.length; i++) {
            dst.set(new Uint8Array(picked[i]!.result.data.source), ranges[i]!.offset);
          }
        });
        if (staged === undefined) {
          return;
        }
        stagingBacking = staged.transient;
        sourceBuffer = staged.buffer;
      }

      if (this._host.isClosed()) {
        return;
      }

      const encoder = this._host.backend.createTextureWorkEncoder();
      const res = this._prepareAndEncodeDetailInstall(encoder, picked, sourceBuffer, ranges);
      tx = res.tx;
      preparedItems = res.preparedItems;
      if (tx === undefined) {
        return;
      }
      this._host.backend.submitTextureWork(encoder);
      accepted = true;
    } finally {
      this._finalizeDetailInstallBatch(accepted, tx, preparedItems, decodedBatch, stagingBacking);
    }
  }

  private _finalizeDetailInstallBatch(
    accepted: boolean,
    tx: NaniteBatchInstallTransaction | undefined,
    preparedItems: readonly PreparedDetailItem[],
    decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>> | undefined,
    stagingBacking: ManagedBufferBacking | undefined
  ): void {
    const handles = tx !== undefined ? tx.settle(accepted) : [];
    const deferredByModel = new Map<
      number,
      {
        readonly entry: UnifiedFineEntry;
        readonly pageIndex: number;
        readonly handle: ResidentPageHandle;
        readonly record: ResidentDetailPage;
      }[]
    >();
    for (let i = 0; i < handles.length; i++) {
      const handle = handles[i];
      const { item, pinnedDeps } = preparedItems[i]!;
      if (handle !== undefined) {
        if (this._host.isClosed() || item.entry.retired || item.entry.resource === undefined) {
          for (const dep of pinnedDeps) {
            if (dep.handle.pinCount > 0) {
              this._host.pool.unpinPage(dep.handle);
            }
          }
          this._host.pool.releasePage(handle, true);
        } else {
          const pageInfo = item.entry.directory!.pages[item.pageIndex]!;
          const modelId = item.entry.tile.modelId;
          const needsPrebind =
            modelId !== undefined &&
            this._host.styles.needsFeatureBindingForGeometry(modelId, item.entry.geometry);
          const record: ResidentDetailPage = {
            handle,
            installedSerial: needsPrebind
              ? Number.MAX_SAFE_INTEGER
              : this._host.backend.frameSubmissionSerial + 2,
            initialPin: true,
            pinnedDeps,
            vertexStart: pageInfo.vertexBase,
            clusterStarts: extractPageClusterVertexStarts(pageInfo),
          };
          item.entry.pages[item.pageIndex] = record;
          this._host.recordPickSlots(item.pageIndex, handle.clusterSlots);
          if (needsPrebind) {
            let list = deferredByModel.get(modelId!);
            if (list === undefined) {
              list = [];
              deferredByModel.set(modelId!, list);
            }
            list.push({ entry: item.entry, pageIndex: item.pageIndex, handle, record });
          } else {
            this._host.scene.setPageResidency(item.entry.resource, item.pageIndex, handle.clusterSlots);
            if (modelId !== undefined) {
              this._host.styles.onPageResident(
                modelId,
                true,
                item.entry.geometry,
                item.pageIndex,
                handle.clusterSlots,
                handle
              );
            }
            this._host.markReselectAndFeedback();
          }
        }
      } else {
        for (const dep of pinnedDeps) {
          if (dep.handle.pinCount > 0) {
            this._host.pool.unpinPage(dep.handle);
          }
        }
      }
    }
    if (tx === undefined) {
      for (const { reserved, pinnedDeps } of preparedItems) {
        this._host.pool.releaseReservation(reserved);
        for (const dep of pinnedDeps) {
          if (dep.handle.pinCount > 0) {
            this._host.pool.unpinPage(dep.handle);
          }
        }
      }
    }
    decodedBatch?.release();
    if (stagingBacking !== undefined) {
      this._host.backend.buffers!.releaseBacking(stagingBacking);
    }

    for (const [modelId, list] of deferredByModel) {
      void this._host.styles
        .bindPagesBeforePublish(
          modelId,
          list.map((d) => ({
            isFine: true,
            geometry: d.entry.geometry,
            pageIndex: d.pageIndex,
            clusterSlots: d.handle.clusterSlots,
            handle: d.handle,
          }))
        )
        .then(
          (boundOk) => boundOk,
          () => false
        )
        .then((boundOk) => {
          let publishedAny = false;
          for (let i = 0; i < list.length; i++) {
            const d = list[i]!;
            const res = d.entry.resource;
            const stillOwnsSlot =
              !this._host.isClosed() &&
              !d.entry.retired &&
              res !== undefined &&
              d.entry.pages[d.pageIndex] === d.record &&
              this._host.pool.isPageAlive(d.handle);
            if (boundOk && stillOwnsSlot && res !== undefined) {
              this._host.pool.touchPage(d.handle);
              d.record.installedSerial = this._host.backend.frameSubmissionSerial + 2;
              this._host.scene.setPageResidency(res, d.pageIndex, d.handle.clusterSlots);
              publishedAny = true;
            } else {
              this._host.styles.onPageEvicted(modelId, true, d.entry.geometry, d.pageIndex, d.handle);
              if (d.entry.pages[d.pageIndex] === d.record) {
                d.entry.pages[d.pageIndex] = undefined;
                this._host.clearPickSlots(d.handle.clusterSlots);
                for (const dep of d.record.pinnedDeps) {
                  if (dep.handle.pinCount > 0) {
                    this._host.pool.unpinPage(dep.handle);
                  }
                }
                if (this._host.pool.isPageAlive(d.handle)) {
                  this._host.pool.releasePage(d.handle, true);
                }
              }
            }
          }
          if (publishedAny) {
            this._host.markReselectAndFeedback();
          }
        });
    }
  }
}
