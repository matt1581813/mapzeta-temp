import { BoundingSphere } from '@cesium/core';
import type { CullingVolume } from '@cesium/core';
import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import type { MeshoptGpuDecoder } from '../../../../gpu/codecs/MeshoptGpuDecoder.js';
import type { FrameView } from '../../../../pipeline/contracts/FrameView.js';
import type { ResourceClient } from '../../../../resources/ResourceClient.js';
import type { Camera } from '../../../../scene/Camera.js';
import { maximumMzttOpenGroup } from '../../../../../shared/nanite/MzttTile.js';
import type { NativeStreamResult } from '../../../../../shared/nanite/NativeStream.js';
import type { NormalizedFeatureBoundsPolicy } from '../../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type { NormalizedModelExplodeOptions } from '../../../../../shared/protocol/ModelStyleProtocol.js';
import type { ResolveMztt } from '../../mztt/MzttPick.js';
import { computeExplodedBoundingSpheres } from '../NaniteExplodeBounds.js';
import type { NaniteFeatureTransformPass } from '../NaniteFeatureTransformPass.js';
import {
  NANITE_POOL_HIGH_WATERMARK,
  NANITE_RELAXED_TILE_RETIRE_DELAY_MS,
} from '../NaniteLimits.js';
import type {
  NaniteBatchInstallItem,
  NaniteBatchInstallTransaction,
  NanitePagePool,
  ReservedPage,
  ResidentPageHandle,
} from '../NanitePagePool.js';
import { computeQuantizedClusterBoxes, type NaniteSceneTable } from '../NaniteSceneTable.js';
import type { NaniteStyleController } from '../NaniteStyleController.js';
import { applyPrecomputedBoundsToResource } from '../NaniteTileMounter.js';
import type { NaniteSourceStagingRing } from './NaniteSourceStagingRing.js';
import {
  BURST_RECOVERY_WINDOW_MS,
  CLOSING_PIXELS,
  INITIAL_OPEN_GROUP,
  MAX_ACTIVE_STYLE_FINE_OPEN_GROUPS,
  MAX_ACTIVE_STYLE_FINE_OPEN_QUOTA,
  MAX_ACTIVE_STYLE_READY_DETAIL_BACKLOG,
  MAX_DETAIL_BATCH_BYTES,
  MAXIMUM_OUTSIDE_ENTRIES,
  OPENING_PIXELS,
  OUTSIDE_RETENTION_MS,
  RELAXED_MAXIMUM_OUTSIDE_ENTRIES,
  buildMeshoptInputs,
  extractPageClusterVertexStarts,
  type MountedTile,
  type PreparedRow,
  type UnifiedFineEntry,
} from './NaniteStreamingTypes.js';

export interface NaniteFineOpenerHost {
  readonly backend: WebGPUBackend;
  readonly resources: ResourceClient;
  readonly pool: NanitePagePool;
  readonly scene: NaniteSceneTable;
  readonly styles: NaniteStyleController;
  readonly staging: NaniteSourceStagingRing;
  readonly tiles: ReadonlySet<MountedTile>;
  readonly instanceToFine: Map<number, UnifiedFineEntry>;
  readonly instanceMeta: Map<number, { readonly component: number; readonly resolve: ResolveMztt }>;
  isClosed(): boolean;
  hadSubmittedFrame(): boolean;
  getTransformPass(): NaniteFeatureTransformPass | undefined;
  getDecoder(): Promise<MeshoptGpuDecoder>;
  getReadyDetailPageCount(): number;
  cancelQueuedEntry(entry: UnifiedFineEntry): void;
  clearEntryEvictedSuppression(entry: UnifiedFineEntry): void;
  onFineEntryReleased(entry: UnifiedFineEntry): void;
  onPoolSpaceFreed(): void;
  recordPickSlots(pageIndex: number, clusterSlots: Uint32Array): void;
  clearPickSlots(clusterSlots: Uint32Array): void;
  markReselectAndFeedback(): void;
}

/**
 * Manages fine-LOD viewport scoring, off-screen retention/eviction, open-group scheduling,
 * fine root page installation, and GPU residency publishing/retirement for mounted MZTT tiles.
 */
export class NaniteFineGroupOpener {
  readonly activeEntries = new Set<UnifiedFineEntry>();
  private readonly _recentlyOutside = new Map<UnifiedFineEntry, number>();
  private _nextOutsideExpiry = Infinity;
  private readonly _explodedFineSphere = new BoundingSphere();
  private readonly _explodedLodSphere = new BoundingSphere();

  constructor(private readonly _host: NaniteFineOpenerHost) {}

  get activeFineResourceCount(): number {
    let count = 0;
    for (const entry of this.activeEntries) {
      if (entry.resource !== undefined) {
        count++;
      }
    }
    return count;
  }

  get recentlyOutsideCount(): number {
    return this._recentlyOutside.size;
  }

  maxOutsideEntries(): number {
    return this._host.pool.occupancyRatio < NANITE_POOL_HIGH_WATERMARK
      ? RELAXED_MAXIMUM_OUTSIDE_ENTRIES
      : MAXIMUM_OUTSIDE_ENTRIES;
  }

  updateFineSelection(
    camera: Camera,
    base: FrameView,
    volume: CullingVolume,
    height: number,
    explodeOpt: NormalizedModelExplodeOptions | undefined,
    explodeOriginEcef: readonly [number, number, number],
    explodeUpEcef: readonly [number, number, number],
    explodeLayerScale: number,
    customActive: boolean,
    customPolicy: NormalizedFeatureBoundsPolicy | undefined,
    customIds: readonly number[] | undefined
  ): void {
    const now = performance.now();
    const pixels = height * Math.abs(base.projection[5]!) * 0.5;
    const explodeOn = explodeOpt !== undefined && explodeOpt.enabled && explodeOpt.progress > 1e-5;
    const manualPad = this._host.styles.maxManualBoundExpandMeters;
    const frustumSphere = this._explodedFineSphere;
    const lodSphere = this._explodedLodSphere;
    for (const tile of this._host.tiles) {
      if (tile.destroyed || tile.catalog === undefined) {
        continue;
      }
      const tileCustom =
        customActive &&
        (customIds === undefined || (tile.modelId !== undefined && customIds.includes(tile.modelId)));
      const tileCustomUnbounded =
        tileCustom &&
        (customPolicy === undefined || customPolicy.mode === 'refit' || customPolicy.mode === 'unbounded');
      const tileCustomBoundedMeters =
        tileCustom && customPolicy?.mode === 'bounded' ? customPolicy.maxDisplacementMeters : 0;
      const tileExplodes =
        !tileCustom &&
        explodeOn &&
        (explodeOpt.modelIds === undefined ||
          (tile.modelId !== undefined && explodeOpt.modelIds.includes(tile.modelId)));
      const effectivePad = Math.max(manualPad, tileCustomBoundedMeters);
      for (const entry of tile.fineEntries) {
        let best = 0;
        let bestPriority = 0;
        const camX = camera.positionWC.x;
        const camY = camera.positionWC.y;
        const camZ = camera.positionWC.z;
        const fwdX = camera.directionWC.x;
        const fwdY = camera.directionWC.y;
        const fwdZ = camera.directionWC.z;
        for (let i = 0; i < entry.placements.length; i++) {
          const p = entry.placements[i]!;
          let testBounds = p.bounds;
          let scoreBounds = p.bounds;
          if (!tileCustomUnbounded && (tileExplodes || effectivePad > 0)) {
            computeExplodedBoundingSpheres(
              p.bounds,
              tileExplodes ? explodeOpt : undefined,
              explodeOriginEcef,
              explodeUpEcef,
              explodeLayerScale,
              effectivePad,
              frustumSphere,
              lodSphere
            );
            testBounds = frustumSphere;
            scoreBounds = lodSphere;
          }
          if (!tileCustomUnbounded && volume.computeVisibility(testBounds) === -1) {
            continue;
          }
          const toX = scoreBounds.center.x - camX;
          const toY = scoreBounds.center.y - camY;
          const toZ = scoreBounds.center.z - camZ;
          const distCenter = Math.hypot(toX, toY, toZ);
          const d = Math.max(0.1, distCenter - scoreBounds.radius);
          const s = (p.error * pixels) / d;
          if (s > best) {
            best = s;
          }
          if (tileCustomUnbounded && entry.resource !== undefined && best < CLOSING_PIXELS) {
            best = CLOSING_PIXELS;
          }
          const fwdProj = toX * fwdX + toY * fwdY + toZ * fwdZ;
          let dirWeight: number;
          let prioDist = d;
          if (fwdProj >= 0) {
            const cosVal = distCenter > 1e-3 ? fwdProj / distCenter : 1.0;
            dirWeight = 0.4 + 0.6 * cosVal;
          } else {
            // Components behind the camera admitted only through conservative explode bounds
            // remain eligible (never culled), but yield queue priority to forward-facing geometry.
            dirWeight = 0.08;
            prioDist = Math.max(1.0, distCenter - p.bounds.radius);
          }
          const prio = ((p.error * pixels) / prioDist) * dirWeight;
          if (prio > bestPriority) {
            bestPriority = prio;
          }
        }
        entry.score = best;
        entry.openPriority = bestPriority;
        if (best < CLOSING_PIXELS) {
          entry.opening?.abort();
          if (entry.queuedPages.size > 0) {
            this._host.cancelQueuedEntry(entry);
          }
          if (entry.resource !== undefined) {
            if (best === 0 || this._host.pool.occupancyRatio < NANITE_POOL_HIGH_WATERMARK) {
              if (!this._recentlyOutside.has(entry)) {
                const exp = now + this._outsideRetentionMs();
                this._recentlyOutside.set(entry, exp);
                this._nextOutsideExpiry = Math.min(this._nextOutsideExpiry, exp);
              }
            } else {
              this.retireFineEntry(entry);
            }
          }
        } else {
          this._recentlyOutside.delete(entry);
        }
      }
      this._selectNextFineEntry(tile);
    }
    this.sweepOutsideEntries(now);
  }

  sweepOutsideEntries(now: number): void {
    const maxOutside = this.maxOutsideEntries();
    if (now < this._nextOutsideExpiry && this._recentlyOutside.size <= maxOutside) {
      return;
    }
    this._nextOutsideExpiry = Infinity;
    for (const [entry, expires] of this._recentlyOutside) {
      if (expires > now && this._recentlyOutside.size <= maxOutside) {
        this._nextOutsideExpiry = expires;
        break;
      }
      this.retireFineEntry(entry);
    }
  }

  evictOldestOutsideEntry(): boolean {
    const next = this._recentlyOutside.keys().next();
    if (next.done) {
      return false;
    }
    this.retireFineEntry(next.value);
    return true;
  }

  startNextFineOpen(tile: MountedTile, afterRead = false): void {
    if (
      tile.destroyed ||
      this._host.isClosed() ||
      tile.catalog === undefined ||
      (tile.openGroups.size > 0 && (!afterRead || tile.openGroups.size >= 2)) ||
      tile.next === undefined
    ) {
      return;
    }
    const activeStyleThrottle = this._host.hadSubmittedFrame() && this._host.styles.hasActiveFeatureTransforms;
    if (
      activeStyleThrottle &&
      (this._activeFineOpenGroups() >= MAX_ACTIVE_STYLE_FINE_OPEN_GROUPS ||
        this._host.getReadyDetailPageCount() >= MAX_ACTIVE_STYLE_READY_DETAIL_BACKLOG)
    ) {
      return;
    }
    const now = performance.now();
    const rawQuota =
      tile.lastFineGroupMs !== undefined && now - tile.lastFineGroupMs <= BURST_RECOVERY_WINDOW_MS
        ? maximumMzttOpenGroup
        : INITIAL_OPEN_GROUP;
    const quota = activeStyleThrottle ? Math.min(rawQuota, MAX_ACTIVE_STYLE_FINE_OPEN_QUOTA) : rawQuota;
    tile.lastFineGroupMs = now;

    const group: { entry: UnifiedFineEntry; key: string; controller: AbortController }[] = [];
    do {
      const entry = tile.next;
      const ticket = { entry, key: crypto.randomUUID(), controller: new AbortController() };
      entry.opening = ticket.controller;
      group.push(ticket);
      this._selectNextFineEntry(tile);
    } while (
      tile.next !== undefined &&
      group.length < quota &&
      !group[0]!.entry.singleOpen &&
      !tile.next.singleOpen
    );

    const groupController = new AbortController();
    const job = this._openFineGroup(tile, group, groupController.signal)
      .catch((error: unknown) => {
        for (const ticket of group) {
          if (!ticket.controller.signal.aborted && !groupController.signal.aborted) {
            ticket.entry.error = error;
          }
        }
      })
      .finally(() => {
        for (const ticket of group) {
          delete ticket.entry.opening;
        }
        tile.openGroups.delete(groupController);
        this._selectNextFineEntry(tile);
        if (
          !tile.destroyed &&
          !this._host.isClosed() &&
          tile.visible &&
          tile.next !== undefined &&
          !(this._host.hadSubmittedFrame() && this._host.styles.hasActiveFeatureTransforms)
        ) {
          queueMicrotask(() => this.startNextFineOpen(tile));
        }
      });
    tile.openGroups.set(groupController, job);
  }

  retireFineEntry(entry: UnifiedFineEntry): void {
    this._recentlyOutside.delete(entry);
    const key = entry.key;
    this.releaseFineGpu(entry, true);
    this._host.onPoolSpaceFreed();
    if (key !== undefined && this._host.resources.active) {
      void this._host.resources.requestNativeStream({ action: 'close', key }).promise.catch(() => {});
    }
    this._selectNextFineEntry(entry.tile);
    this._host.markReselectAndFeedback();
  }

  releaseFineGpu(entry: UnifiedFineEntry, restoreBoot: boolean): void {
    entry.retired = true;
    this.activeEntries.delete(entry);
    this._recentlyOutside.delete(entry);
    this._host.onFineEntryReleased(entry);

    for (let i = 0; i < entry.placements.length; i++) {
      const p = entry.placements[i]!;
      if (p.fineInst !== undefined) {
        this._host.instanceToFine.delete(p.fineInst.instanceId);
        this._host.instanceMeta.delete(p.fineInst.instanceId);
        this._host.scene.removeInstance(p.fineInst);
        p.fineInst = undefined;
      }
      if (restoreBoot && !entry.tile.destroyed) {
        this._host.scene.setInstanceVisible(p.bootInst, entry.tile.visible);
        if (entry.tile.modelId !== undefined) {
          this._host.styles.syncComponentInstance(entry.tile.modelId, p.component, p.bootInst);
        }
      }
    }
    if (restoreBoot && !entry.tile.destroyed && entry.tile.modelId !== undefined) {
      const bootHandle = entry.tile.bootPageByGeom.get(entry.geometry);
      if (bootHandle !== undefined) {
        this._host.styles.onPageResident(
          entry.tile.modelId,
          false,
          entry.geometry,
          0,
          bootHandle.clusterSlots,
          bootHandle
        );
      }
    }

    for (let p = 0; p < entry.pages.length; p++) {
      const page = entry.pages[p];
      if (page !== undefined) {
        if (entry.tile.modelId !== undefined) {
          this._host.styles.onPageEvicted(entry.tile.modelId, true, entry.geometry, p, page.handle);
        }
        this._host.clearPickSlots(page.handle.clusterSlots);
        this._host.pool.releasePage(page.handle, true);
        entry.pages[p] = undefined;
      }
    }

    if (entry.resource !== undefined) {
      if (entry.tile.modelId !== undefined) {
        this._host.getTransformPass()?.unregisterTileRefitResource(entry.tile.modelId, entry.resource.resourceSlot);
      }
      this._host.scene.unregisterResource(entry.resource);
      entry.resource = undefined;
    }
    entry.key = undefined;
    entry.directory = undefined;
    entry.routing = undefined;
    entry.pages = [];
  }

  private _outsideRetentionMs(): number {
    return this._host.pool.occupancyRatio < NANITE_POOL_HIGH_WATERMARK
      ? NANITE_RELAXED_TILE_RETIRE_DELAY_MS
      : OUTSIDE_RETENTION_MS;
  }

  private _selectNextFineEntry(tile: MountedTile): void {
    tile.next = undefined;
    if (tile.destroyed || this._host.isClosed() || tile.catalog === undefined) {
      return;
    }
    let bestPriority = -1;
    for (let i = 0; i < tile.fineEntries.length; i++) {
      const entry = tile.fineEntries[i]!;
      if (
        entry.resource === undefined &&
        entry.error === undefined &&
        entry.opening === undefined &&
        entry.score >= OPENING_PIXELS &&
        entry.openPriority > bestPriority
      ) {
        bestPriority = entry.openPriority;
        tile.next = entry;
      }
    }
  }

  private _activeFineOpenGroups(): number {
    let total = 0;
    for (const tile of this._host.tiles) {
      total += tile.openGroups.size;
    }
    return total;
  }

  private async _openFineGroup(
    tile: MountedTile,
    group: readonly { entry: UnifiedFineEntry; key: string; controller: AbortController }[],
    signal: AbortSignal
  ): Promise<void> {
    const first = group[0]!;
    const readSignal = group.length === 1 ? AbortSignal.any([signal, first.controller.signal]) : signal;
    let rows: readonly PreparedRow[];
    try {
      const release = await tile.loader.fineReads.acquire(readSignal);
      let response: NativeStreamResult;
      try {
        response = await this._host.resources.requestMzttFine(
          {
            tile: tile.request,
            catalog: tile.catalog!,
            row: first.entry.row,
            key: first.key,
            ...(group.length === 1
              ? {}
              : {
                  additional: group.slice(1).map((t) => ({ row: t.entry.row, key: t.key })),
                }),
          },
          readSignal,
          release
        ).promise;
      } finally {
        release();
      }
      if (
        response.kind !== 'preparedRoots' ||
        response.rows.length !== group.length ||
        response.rows.some((r, i) => r.root.key !== group[i]!.key)
      ) {
        throw new Error('Unexpected MZTT detail directory batch.');
      }
      rows = response.rows;
      if (!tile.destroyed && tile.visible) {
        this.startNextFineOpen(tile, true);
      }
    } catch (error) {
      if (this._host.resources.active) {
        const closeReq =
          group.length === 1
            ? ({ action: 'close', key: first.key } as const)
            : ({ action: 'closeMany', keys: group.map((t) => t.key) } as const);
        await this._host.resources.requestNativeStream(closeReq).promise;
      }
      for (const ticket of group) {
        if (!signal.aborted && !ticket.controller.signal.aborted) {
          if (group.length > 1) {
            ticket.entry.singleOpen = true;
          } else {
            ticket.entry.error = error;
          }
        }
      }
      return;
    }

    const align = this._host.backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

    const validIndices: number[] = [];
    for (let i = 0; i < group.length; i++) {
      const ticket = group[i]!;
      if (
        this._host.isClosed() ||
        tile.destroyed ||
        signal.aborted ||
        ticket.controller.signal.aborted ||
        rows[i]!.root.data.encoding !== undefined
      ) {
        if (rows[i]!.root.data.encoding !== undefined && group.length > 1) {
          ticket.entry.singleOpen = true;
        }
        continue;
      }
      validIndices.push(i);
    }

    const firstRow = rows[0];
    const isSingleEncoded =
      group.length === 1 &&
      !this._host.isClosed() &&
      !tile.destroyed &&
      !signal.aborted &&
      !first.controller.signal.aborted &&
      firstRow !== undefined &&
      firstRow.root.data.encoding !== undefined;
    const unusedKeys: string[] = [];
    for (let i = 0; i < group.length; i++) {
      if (i === 0 && isSingleEncoded) {
        continue;
      }
      if (!validIndices.includes(i)) {
        unusedKeys.push(group[i]!.key);
      }
    }
    if (unusedKeys.length > 0 && this._host.resources.active) {
      await this._host.resources.requestNativeStream({ action: 'closeMany', keys: unusedKeys }).promise;
    }

    if (validIndices.length === 0) {
      if (group.length === 1 && !signal.aborted && !first.controller.signal.aborted && !tile.destroyed) {
        await this._installSingleFineRoot(tile, first.entry, first.key, rows[0]!, readSignal);
      }
      return;
    }

    let cursor = 0;
    while (cursor < validIndices.length) {
      const sub: {
        readonly entry: UnifiedFineEntry;
        readonly key: string;
        readonly row: PreparedRow;
        readonly paddedSize: number;
      }[] = [];
      let subBytes = 0;
      while (cursor < validIndices.length) {
        const idx = validIndices[cursor]!;
        const row = rows[idx]!;
        const paddedSize = Math.max(4, Math.ceil(row.root.data.source.byteLength / 4) * 4);
        const step = alignBytes(paddedSize);
        if (sub.length > 0 && subBytes + step > MAX_DETAIL_BATCH_BYTES) {
          break;
        }
        sub.push({ entry: group[idx]!.entry, key: group[idx]!.key, row, paddedSize });
        subBytes += step;
        cursor++;
      }

      const unpinnedCleanKeys: string[] = [];
      const offsets: number[] = [];
      let off = 0;
      for (const item of sub) {
        const aligned = alignBytes(off);
        offsets.push(aligned);
        off = aligned + item.paddedSize;
      }
      const staged = this._host.staging.stageBytes(off, 'nanite unified fine root staging', (dst) => {
        for (let i = 0; i < sub.length; i++) {
          dst.set(new Uint8Array(sub[i]!.row.root.data.source), offsets[i]!);
        }
      });
      if (staged === undefined) {
        for (const item of sub) {
          unpinnedCleanKeys.push(item.key);
        }
        if (this._host.resources.active) {
          await this._host.resources.requestNativeStream({ action: 'closeMany', keys: unpinnedCleanKeys })
            .promise;
        }
        continue;
      }

      const stagingBacking = staged.transient;
      const stagingBuffer = staged.buffer;

      const installed: {
        readonly item: (typeof sub)[number];
        readonly subIdx: number;
        readonly boxes: Float32Array<ArrayBuffer>;
        readonly reserved: ReservedPage;
      }[] = [];
      let tx: NaniteBatchInstallTransaction | undefined;
      let accepted = false;
      const rootsToBind: {
        readonly item: (typeof sub)[number];
        readonly handle: ResidentPageHandle;
      }[] = [];
      try {
        for (let i = 0; i < sub.length; i++) {
          const item = sub[i]!;
          if (this._host.isClosed() || tile.destroyed || item.entry.opening === undefined) {
            unpinnedCleanKeys.push(item.key);
            continue;
          }
          const boxes = computeQuantizedClusterBoxes(item.row.root.data, item.row.directory, 0);
          let reserved = this._host.pool.planAndReservePage(item.entry.pageOwner, 0, item.row.root.data, 0, {
            clusterBounds: boxes,
            cullMode: 0,
            blend: false,
          });
          if (reserved === undefined && this.evictOldestOutsideEntry()) {
            reserved = this._host.pool.planAndReservePage(item.entry.pageOwner, 0, item.row.root.data, 0, {
              clusterBounds: boxes,
              cullMode: 0,
              blend: false,
            });
          }
          if (reserved === undefined) {
            unpinnedCleanKeys.push(item.key);
            continue;
          }
          installed.push({ item, subIdx: i, boxes, reserved });
        }

        if (installed.length > 0 && !this._host.isClosed() && !tile.destroyed) {
          const installItems: NaniteBatchInstallItem[] = [];
          for (let i = 0; i < installed.length; i++) {
            const rec = installed[i]!;
            installItems.push({
              reserved: rec.reserved,
              sourceBinding: {
                buffer: stagingBuffer,
                offset: offsets[rec.subIdx]!,
                size: rec.item.paddedSize,
              },
              rawParameters: rec.item.row.root.data.parameters,
            });
          }
          const encoder = this._host.backend.createTextureWorkEncoder();
          tx = this._host.pool.encodeInstallBatch(encoder, installItems);
          this._host.backend.submitTextureWork(encoder);
          accepted = true;
        }
      } finally {
        const handles = tx !== undefined ? tx.settle(accepted) : [];
        for (let i = 0; i < handles.length; i++) {
          const handle = handles[i];
          const { item } = installed[i]!;
          if (handle !== undefined) {
            if (this._host.isClosed() || tile.destroyed || item.entry.opening?.signal.aborted) {
              this._host.pool.releasePage(handle, true);
              unpinnedCleanKeys.push(item.key);
            } else if (
              tile.modelId !== undefined &&
              this._host.styles.needsFeatureBindingForGeometry(tile.modelId, item.entry.geometry)
            ) {
              rootsToBind.push({ item, handle });
            } else {
              this._publishFineEntry(tile, item.entry, item.key, item.row, handle, false);
            }
          } else {
            unpinnedCleanKeys.push(item.key);
          }
        }
        if (tx === undefined) {
          for (const rec of installed) {
            this._host.pool.releaseReservation(rec.reserved);
            unpinnedCleanKeys.push(rec.item.key);
          }
        }
        if (stagingBacking !== undefined) {
          this._host.backend.buffers!.releaseBacking(stagingBacking);
        }
      }

      if (rootsToBind.length > 0 && tile.modelId !== undefined) {
        let boundOk = false;
        try {
          boundOk = await this._host.styles.bindPagesBeforePublish(
            tile.modelId,
            rootsToBind.map((r) => ({
              isFine: true,
              geometry: r.item.entry.geometry,
              pageIndex: 0,
              clusterSlots: r.handle.clusterSlots,
              handle: r.handle,
            }))
          );
        } catch {
          boundOk = false;
        }
        for (const r of rootsToBind) {
          if (
            !boundOk ||
            this._host.isClosed() ||
            tile.destroyed ||
            r.item.entry.opening?.signal.aborted ||
            !this._host.pool.isPageAlive(r.handle)
          ) {
            this._host.styles.onPageEvicted(tile.modelId, true, r.item.entry.geometry, 0, r.handle);
            if (this._host.pool.isPageAlive(r.handle)) {
              this._host.pool.releasePage(r.handle, true);
            }
            unpinnedCleanKeys.push(r.item.key);
          } else {
            this._publishFineEntry(tile, r.item.entry, r.item.key, r.item.row, r.handle, true);
          }
        }
      }

      if (unpinnedCleanKeys.length > 0 && this._host.resources.active) {
        await this._host.resources.requestNativeStream({ action: 'closeMany', keys: unpinnedCleanKeys }).promise;
      }
    }
  }

  private async _installSingleFineRoot(
    tile: MountedTile,
    entry: UnifiedFineEntry,
    key: string,
    row: PreparedRow,
    signal: AbortSignal
  ): Promise<void> {
    const decoder = await this._host.getDecoder();
    signal.throwIfAborted();
    const decoded = await decoder.decodeChunks(buildMeshoptInputs(row.root.data), signal);
    let reserved: ReservedPage | undefined;
    let tx: ReturnType<NanitePagePool['encodeInstall']> | undefined;
    let accepted = false;
    let handle: ResidentPageHandle | undefined;
    try {
      const boxes = computeQuantizedClusterBoxes(row.root.data, row.directory, 0);
      reserved = this._host.pool.planAndReservePage(entry.pageOwner, 0, row.root.data, 0, {
        clusterBounds: boxes,
        cullMode: 0,
        blend: false,
      });
      if (reserved === undefined && this.evictOldestOutsideEntry()) {
        reserved = this._host.pool.planAndReservePage(entry.pageOwner, 0, row.root.data, 0, {
          clusterBounds: boxes,
          cullMode: 0,
          blend: false,
        });
      }
      if (reserved === undefined || signal.aborted || tile.destroyed || this._host.isClosed()) {
        if (reserved !== undefined) {
          this._host.pool.releaseReservation(reserved);
          reserved = undefined;
        }
        if (this._host.resources.active) {
          await this._host.resources.requestNativeStream({ action: 'close', key }).promise;
        }
        return;
      }
      const encoder = this._host.backend.createTextureWorkEncoder();
      tx = this._host.pool.encodeInstall(
        encoder,
        reserved,
        { buffer: decoded.buffer, offset: 0, size: decoded.byteLength },
        row.root.data.parameters
      );
      this._host.backend.submitTextureWork(encoder);
      accepted = true;
    } finally {
      decoded.release();
      if (tx === undefined && reserved !== undefined) {
        this._host.pool.releaseReservation(reserved);
      }
      handle = tx?.settle(accepted);
    }
    if (handle !== undefined) {
      if (this._host.isClosed() || tile.destroyed || signal.aborted) {
        this._host.pool.releasePage(handle, true);
        if (this._host.resources.active) {
          await this._host.resources.requestNativeStream({ action: 'close', key }).promise;
        }
        return;
      }
      let prebound = false;
      if (
        tile.modelId !== undefined &&
        this._host.styles.needsFeatureBindingForGeometry(tile.modelId, entry.geometry)
      ) {
        let boundOk = false;
        try {
          boundOk = await this._host.styles.bindPagesBeforePublish(tile.modelId, [
            {
              isFine: true,
              geometry: entry.geometry,
              pageIndex: 0,
              clusterSlots: handle.clusterSlots,
              handle,
            },
          ]);
        } catch {
          boundOk = false;
        }
        prebound = boundOk;
        if (
          !boundOk ||
          this._host.isClosed() ||
          tile.destroyed ||
          signal.aborted ||
          !this._host.pool.isPageAlive(handle)
        ) {
          this._host.styles.onPageEvicted(tile.modelId, true, entry.geometry, 0, handle);
          if (this._host.pool.isPageAlive(handle)) {
            this._host.pool.releasePage(handle, true);
          }
          if (this._host.resources.active) {
            await this._host.resources.requestNativeStream({ action: 'close', key }).promise.catch(() => {});
          }
          return;
        }
      }
      this._publishFineEntry(tile, entry, key, row, handle, prebound);
    }
  }

  private _publishFineEntry(
    tile: MountedTile,
    entry: UnifiedFineEntry,
    key: string,
    row: PreparedRow,
    rootHandle: ResidentPageHandle,
    featurePrebound = false
  ): void {
    const { directory, routing } = row;
    entry.retired = false;
    entry.key = key;
    entry.directory = directory;
    entry.routing = routing;
    entry.pages = new Array(directory.pages.length);
    entry.pagePriority = new Uint32Array(directory.pages.length);
    const maskWords = Math.max(2, Math.ceil(directory.pages.length / 32));
    if (entry.wantedMask.length < maskWords) {
      entry.wantedMask = new Uint32Array(maskWords);
      entry.usedMask = new Uint32Array(maskWords);
    } else {
      entry.wantedMask.fill(0);
      entry.usedMask.fill(0);
    }
    entry.queuedPages.clear();
    entry.inflightPages.clear();
    this._host.clearEntryEvictedSuppression(entry);

    const resource = this._host.scene.registerResource(directory);
    entry.resource = resource;
    applyPrecomputedBoundsToResource(
      this._host.scene,
      this._host.getTransformPass(),
      tile,
      entry.geometry,
      resource,
      true,
      directory
    );
    this._host.recordPickSlots(0, rootHandle.clusterSlots);
    this._host.scene.setPageResidency(resource, 0, rootHandle.clusterSlots);
    entry.pages[0] = {
      handle: rootHandle,
      installedSerial: this._host.backend.frameSubmissionSerial + 1,
      initialPin: false,
      pinnedDeps: [],
      vertexStart: directory.pages[0]!.vertexBase,
      clusterStarts: extractPageClusterVertexStarts(directory.pages[0]!),
    };

    for (let i = 0; i < entry.placements.length; i++) {
      const p = entry.placements[i]!;
      this._host.scene.setInstanceVisible(p.bootInst, false);
      const fineInst = this._host.scene.addInstance(resource, {
        modelMatrix: p.modelMatrix,
        color: p.color,
        cullMode: p.cullMode,
        blend: p.blend,
        visible: tile.visible,
      });
      p.fineInst = fineInst;
      this._host.instanceToFine.set(fineInst.instanceId, entry);
      this._host.instanceMeta.set(fineInst.instanceId, { component: p.component, resolve: tile.pickResolve });
      if (tile.modelId !== undefined) {
        this._host.styles.syncComponentInstance(tile.modelId, p.component, fineInst);
      }
    }
    if (tile.modelId !== undefined && !featurePrebound) {
      this._host.styles.onPageResident(tile.modelId, true, entry.geometry, 0, rootHandle.clusterSlots, rootHandle);
    }

    this.activeEntries.add(entry);
    this._host.markReselectAndFeedback();
  }
}
