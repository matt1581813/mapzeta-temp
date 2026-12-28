import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { DecodedFeaturePage, FeaturePageSelector } from '../../../../shared/nanite/NativeStream.js';
import {
  NaniteFeatureStylePool,
  type DecodedClusterFeatureBinding,
} from './NaniteFeatureStylePool.js';
import type { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import type { NanitePagePool, ResidentPageHandle } from './NanitePagePool.js';
import {
  pageBindingKey,
  type InflightFeaturePage,
  type StyleMutationOutcome,
  type TileStyleRecord,
} from './NaniteStyleTypes.js';

export interface StyleCatalogFetcherHost {
  readonly pool: NaniteFeatureStylePool;
  readonly pagePool: NanitePagePool;
  readonly resources: ResourceClient;
  readonly tilesByModel: ReadonlyMap<number, TileStyleRecord>;
  getTransformPass(): NaniteFeatureTransformPass | undefined;
  doesGlobalTransformCoverModel(modelId: number): boolean;
  onAsyncMutation(outcome: StyleMutationOutcome): void;
}

interface PageFetchRequest {
  readonly sel: FeaturePageSelector;
  readonly isFine: boolean;
  readonly clusterSlots: Uint32Array;
  readonly handle: ResidentPageHandle | undefined;
}

/**
 * Manages asynchronous MZFT/MZFB catalog loading, precomputed bounds reads,
 * on-demand per-page feature ID fetching/binding, and LRU eviction cleanup.
 */
export class NaniteStyleCatalogFetcher {
  constructor(private readonly _host: StyleCatalogFetcherHost) {}

  needsFeatureBindingForGeometry(modelId: number, geometry: number): boolean {
    const tile = this._host.tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || tile.reg.featureDescriptor === undefined) {
      return false;
    }
    const sets = tile.styledGeometries.get(geometry) ?? tile.destructionBindings.get(geometry);
    return sets !== undefined && sets.size > 0;
  }

  /**
   * Pre-bind MZFT feature metadata for newly transcoded (still pinned, not yet published) pages
   * so clusters never render unexploded/unstyled ghost frames before their featureMeta arrives.
   */
  async bindPagesBeforePublish(
    modelId: number,
    pages: readonly {
      readonly isFine: boolean;
      readonly geometry: number;
      readonly pageIndex: number;
      readonly clusterSlots: Uint32Array;
      readonly handle?: ResidentPageHandle | undefined;
    }[]
  ): Promise<boolean> {
    const tile = this._host.tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || tile.reg.featureDescriptor === undefined || pages.length === 0) {
      return true;
    }
    const toFetch: PageFetchRequest[] = [];
    const sharedPromises: Promise<boolean>[] = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i]!;
      if (p.handle !== undefined && !this._host.pagePool.isPageAlive(p.handle)) {
        return false;
      }
      const sets = tile.styledGeometries.get(p.geometry) ?? tile.destructionBindings.get(p.geometry);
      if (sets === undefined || sets.size === 0) {
        continue;
      }
      for (const set of sets) {
        const key = pageBindingKey(p.isFine, p.geometry, p.pageIndex, set);
        const existingBound = tile.boundPages.get(key);
        if (
          existingBound !== undefined &&
          existingBound.clusterSlots === p.clusterSlots &&
          existingBound.handle === p.handle
        ) {
          continue;
        }
        const existingInflight = tile.inflightPages.get(key);
        if (
          existingInflight !== undefined &&
          existingInflight.clusterSlots === p.clusterSlots &&
          existingInflight.handle === p.handle
        ) {
          sharedPromises.push(existingInflight.promise);
          continue;
        }
        toFetch.push({
          sel: { geometry: p.geometry, page: p.pageIndex, set },
          isFine: p.isFine,
          clusterSlots: p.clusterSlots,
          handle: p.handle,
        });
      }
    }
    let allOk = true;
    if (toFetch.length > 0) {
      const res = await this._launchFeaturePageFetch(tile, toFetch, false, true);
      if (res.failed) {
        allOk = false;
      }
    }
    if (sharedPromises.length > 0) {
      const sharedResults = await Promise.all(sharedPromises);
      if (sharedResults.some((ok) => !ok)) {
        allOk = false;
      }
    }
    return allOk && tile.alive;
  }

  onPageResident(
    modelId: number,
    isFine: boolean,
    geometry: number,
    pageIndex: number,
    clusterSlots: Uint32Array,
    handle?: ResidentPageHandle
  ): void {
    const tile = this._host.tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || tile.reg.featureDescriptor === undefined) {
      return;
    }
    if (handle !== undefined && !this._host.pagePool.isPageAlive(handle)) {
      return;
    }
    const sets = tile.styledGeometries.get(geometry) ?? tile.destructionBindings.get(geometry);
    if (sets === undefined || sets.size === 0) {
      return;
    }
    const toFetch: PageFetchRequest[] = [];
    for (const set of sets) {
      const key = pageBindingKey(isFine, geometry, pageIndex, set);
      const existingBound = tile.boundPages.get(key);
      if (
        existingBound !== undefined &&
        existingBound.clusterSlots === clusterSlots &&
        existingBound.handle === handle
      ) {
        continue;
      }
      const existingInflight = tile.inflightPages.get(key);
      if (
        existingInflight !== undefined &&
        existingInflight.clusterSlots === clusterSlots &&
        existingInflight.handle === handle
      ) {
        continue;
      }
      toFetch.push({ sel: { geometry, page: pageIndex, set }, isFine, clusterSlots, handle });
    }
    if (toFetch.length > 0) {
      void this._launchFeaturePageFetch(tile, toFetch, true, false);
    }
  }

  onPageEvicted(
    modelId: number,
    isFine: boolean,
    geometry: number,
    pageIndex: number,
    evictedHandle?: ResidentPageHandle
  ): void {
    const tile = this._host.tilesByModel.get(modelId);
    if (tile === undefined) {
      return;
    }
    const prefix = `${isFine ? 'f' : 'b'}:${geometry}:${pageIndex}:`;
    for (const [key, bound] of tile.boundPages) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      if (evictedHandle !== undefined && bound.handle !== undefined && bound.handle !== evictedHandle) {
        continue;
      }
      for (const span of bound.spans) {
        this._host.pool.freeSpan(span.word, span.length);
      }
      tile.boundPages.delete(key);
      tile.reducedPages.delete(key);
    }
  }

  releaseUnusedFeatureBindings(tile: TileStyleRecord): void {
    for (const [key, bound] of tile.boundPages) {
      if (
        tile.styledGeometries.get(bound.geometry)?.has(bound.set) ||
        tile.destructionBindings.get(bound.geometry)?.has(bound.set)
      ) {
        continue;
      }

      const clears = Array.from(bound.clusterSlots, (slot) => ({
        slot,
        featureMeta: 0,
        featureDataByteOffset: 0,
      }));

      this._host.pagePool.writeClusterFeatureBindings(clears, bound.handle);

      for (const span of bound.spans) {
        this._host.pool.freeSpan(span.word, span.length);
      }

      tile.boundPages.delete(key);
      tile.reducedPages.delete(key);
    }
  }

  async bindStyledResidentPages(
    tile: TileStyleRecord,
    outcome: StyleMutationOutcome
  ): Promise<StyleMutationOutcome> {
    let { occlusionDirty, outlineDirty, styleDirty } = outcome;

    if (tile.reg.featureDescriptor !== undefined && tile.styledGeometries.size > 0) {
      const toFetch: PageFetchRequest[] = [];
      const waitInflight: Promise<boolean>[] = [];
      for (const [geom, sets] of tile.styledGeometries) {
        const residentPages = tile.reg.getResidentPagesForGeometry(geom);
        for (const page of residentPages) {
          for (const set of sets) {
            const key = pageBindingKey(page.isFine, geom, page.pageIndex, set);
            const existingBound = tile.boundPages.get(key);
            if (
              existingBound !== undefined &&
              existingBound.clusterSlots === page.clusterSlots &&
              existingBound.handle === page.handle
            ) {
              continue;
            }
            const existingInflight = tile.inflightPages.get(key);
            if (
              existingInflight !== undefined &&
              existingInflight.clusterSlots === page.clusterSlots &&
              existingInflight.handle === page.handle
            ) {
              waitInflight.push(existingInflight.promise);
              continue;
            }
            toFetch.push({
              sel: { geometry: geom, page: page.pageIndex, set },
              isFine: page.isFine,
              clusterSlots: page.clusterSlots,
              handle: page.handle,
            });
          }
        }
      }
      if (toFetch.length > 0) {
        const boundOutcome = await this._launchFeaturePageFetch(tile, toFetch, false, false);
        occlusionDirty ||= boundOutcome.occlusionDirty;
        outlineDirty ||= boundOutcome.outlineDirty;
        styleDirty ||= boundOutcome.styleDirty;
      }
      if (waitInflight.length > 0) {
        await Promise.all(waitInflight);
      }
    }

    return {
      occlusionDirty,
      outlineDirty,
      styleDirty,
      ...(outcome.reselectOnly ? { reselectOnly: true } : {}),
    };
  }

  async prefetchExplodeFeaturePages(tile: TileStyleRecord): Promise<void> {
    const cat = tile.allCatalog;
    if (
      !tile.alive ||
      tile.reg.featureDescriptor === undefined ||
      cat === null ||
      cat === undefined ||
      !this._host.doesGlobalTransformCoverModel(tile.reg.modelId)
    ) {
      return;
    }
    const geoms = new Set<number>();
    for (const g of cat.constantGeometries) {
      geoms.add(g);
    }
    for (const g of cat.pagedGeometries) {
      geoms.add(g);
    }
    const set = cat.set;
    const toFetch: PageFetchRequest[] = [];
    const waitInflight: Promise<boolean>[] = [];
    for (const geom of geoms) {
      const residentPages = tile.reg.getResidentPagesForGeometry(geom);
      for (const page of residentPages) {
        const key = pageBindingKey(page.isFine, geom, page.pageIndex, set);
        const existingBound = tile.boundPages.get(key);
        if (
          existingBound !== undefined &&
          existingBound.clusterSlots === page.clusterSlots &&
          existingBound.handle === page.handle
        ) {
          continue;
        }
        const existingInflight = tile.inflightPages.get(key);
        if (
          existingInflight !== undefined &&
          existingInflight.clusterSlots === page.clusterSlots &&
          existingInflight.handle === page.handle
        ) {
          waitInflight.push(existingInflight.promise);
          continue;
        }
        toFetch.push({
          sel: { geometry: geom, page: page.pageIndex, set },
          isFine: page.isFine,
          clusterSlots: page.clusterSlots,
          handle: page.handle,
        });
      }
    }
    if (toFetch.length > 0) {
      await this._launchFeaturePageFetch(tile, toFetch, false, false, set);
    }
    if (waitInflight.length > 0) {
      await Promise.all(waitInflight);
    }
  }

  async ensureAllCatalog(tile: TileStyleRecord): Promise<void> {
    if (tile.allCatalog !== undefined && tile.precomputedBounds !== undefined) {
      return;
    }
    const desc = tile.reg.featureDescriptor;
    if (desc === undefined) {
      tile.allCatalog = null;
      tile.precomputedBounds = null;
      return;
    }
    const needCatalog = tile.allCatalog === undefined;
    const needBounds = tile.precomputedBounds === undefined;
    const opCatalog = needCatalog
      ? this._host.resources.requestNativeStream({
          action: 'resolveFeatureTargets',
          ...desc,
          queries: [{ kind: 'all' }],
        })
      : undefined;
    const opBounds = needBounds
      ? this._host.resources.requestNativeStream({
          action: 'readFeatureBounds',
          ...desc,
        })
      : undefined;
    const onAbort = () => {
      opCatalog?.cancel();
      opBounds?.cancel();
    };
    tile.abortController.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const [catReply, boundsReply] = await Promise.all([
        opCatalog?.promise,
        opBounds?.promise.catch(() => undefined),
      ]);
      if (!tile.alive) {
        return;
      }
      if (catReply !== undefined) {
        if (catReply.kind !== 'featureTargets') {
          throw new Error('Unexpected native stream reply for resolveFeatureTargets(all).');
        }
        const matches = catReply.results[0]?.matches ?? [];
        const instComps: number[] = [];
        const instLocalIds: number[] = [];
        for (let mi = 0; mi < matches.length; mi++) {
          const m = matches[mi]!;
          if (m.setKind === 1 && m.constantComponents.length > 0) {
            const ids = m.constantComponentLocalIds;
            const hasIds = ids !== undefined && ids.length === m.constantComponents.length;
            for (let ci = 0; ci < m.constantComponents.length; ci++) {
              const comp = m.constantComponents[ci]!;
              instComps.push(comp);
              instLocalIds.push(hasIds ? ids[ci]! : comp);
            }
          }
        }
        tile.instanceExplodeComponents = instComps;
        tile.instanceExplodeLocalIds = instLocalIds;
        const primary = matches.find((m) => m.setKind === 0 && m.localCount > 0);
        if (primary === undefined) {
          tile.allCatalog = null;
        } else {
          let constantGeometryLocalIds: Map<number, number> | undefined;
          if (
            primary.constantGeometryLocalIds !== undefined &&
            primary.constantGeometryLocalIds.length === primary.constantGeometries.length
          ) {
            constantGeometryLocalIds = new Map<number, number>();
            for (let i = 0; i < primary.constantGeometries.length; i++) {
              constantGeometryLocalIds.set(
                primary.constantGeometries[i]!,
                primary.constantGeometryLocalIds[i]!
              );
            }
          }
          tile.allCatalog = {
            set: primary.set,
            localCount: primary.localCount,
            constantComponents: primary.constantComponents,
            constantGeometries: primary.constantGeometries,
            constantGeometryLocalIds,
            pagedGeometries: primary.pagedGeometries,
          };
        }
      }
      if (needBounds) {
        if (boundsReply !== undefined && boundsReply.kind === 'featureBounds') {
          tile.precomputedBounds = boundsReply.bounds;
        } else {
          tile.precomputedBounds = null;
        }
      }
    } catch {
      // Leave tile.allCatalog === undefined on transient network/abort errors so subsequent calls can retry.
    } finally {
      tile.abortController.signal.removeEventListener('abort', onAbort);
    }
  }

  enqueuePageForReduce(
    tile: TileStyleRecord,
    key: string,
    geometry: number,
    clusterSlots: Uint32Array,
    ownerHandle?: ResidentPageHandle
  ): void {
    if (tile.precomputedBounds?.hasFeatureBounds) {
      tile.reducedPages.add(key);
      return;
    }
    const transformPass = this._host.getTransformPass();
    if (transformPass === undefined || clusterSlots.length === 0) {
      return;
    }
    const repComp = tile.compsByGeom.get(geometry)?.[0] ?? 0;
    const batch: { clusterSlot: number; compIndex: number; ownerHandle?: ResidentPageHandle | undefined }[] =
      new Array(clusterSlots.length);
    for (let i = 0; i < clusterSlots.length; i++) {
      batch[i] = { clusterSlot: clusterSlots[i]!, compIndex: repComp, ownerHandle };
    }
    transformPass.enqueueBoundClusters(tile.reg.modelId, batch);
    if (tile.extraPlacementTransforms.size > 0) {
      for (const extra of tile.extraPlacementTransforms.values()) {
        if (extra.geometry !== geometry) {
          continue;
        }
        const exBatch: {
          clusterSlot: number;
          compIndex: number;
          ownerHandle?: ResidentPageHandle | undefined;
        }[] = new Array(clusterSlots.length);
        for (let i = 0; i < clusterSlots.length; i++) {
          exBatch[i] = { clusterSlot: clusterSlots[i]!, compIndex: extra.component, ownerHandle };
        }
        transformPass.enqueueBoundClusters(extra.key, exBatch);
      }
    }
    tile.reducedPages.add(key);
  }

  private _launchFeaturePageFetch(
    tile: TileStyleRecord,
    requests: readonly PageFetchRequest[],
    notifyAsync: boolean,
    skipResidencyCheck: boolean,
    allowedPrefetchSet?: number
  ): Promise<StyleMutationOutcome & { readonly failed: boolean }> {
    const entries: { key: string; entry: InflightFeaturePage }[] = [];
    const fetchPromise = this._fetchAndBindFeaturePages(
      tile,
      requests,
      notifyAsync,
      skipResidencyCheck,
      allowedPrefetchSet
    );
    const okPromise = fetchPromise.then(
      (res) => !res.failed,
      () => false
    );
    for (let i = 0; i < requests.length; i++) {
      const r = requests[i]!;
      const key = pageBindingKey(r.isFine, r.sel.geometry, r.sel.page, r.sel.set);
      const entry: InflightFeaturePage = {
        clusterSlots: r.clusterSlots,
        handle: r.handle,
        promise: okPromise,
      };
      tile.inflightPages.set(key, entry);
      entries.push({ key, entry });
    }
    void okPromise.finally(() => {
      for (const item of entries) {
        if (tile.inflightPages.get(item.key) === item.entry) {
          tile.inflightPages.delete(item.key);
        }
      }
    });
    return fetchPromise;
  }

  private async _fetchAndBindFeaturePages(
    tile: TileStyleRecord,
    requests: readonly PageFetchRequest[],
    notifyAsync = true,
    skipResidencyCheck = false,
    allowedPrefetchSet?: number
  ): Promise<StyleMutationOutcome & { readonly failed: boolean }> {
    const desc = tile.reg.featureDescriptor;
    if (desc === undefined || requests.length === 0) {
      return { occlusionDirty: false, outlineDirty: false, styleDirty: false, failed: false };
    }
    // Chunk readFeaturePages to respect the NativeStream protocol limit (<= 4096 selectors per request).
    const MAX_SELECTORS_PER_REQ = 4096;
    const decodedPages: DecodedFeaturePage[] = [];
    for (let offset = 0; offset < requests.length; offset += MAX_SELECTORS_PER_REQ) {
      const slice = requests.slice(offset, offset + MAX_SELECTORS_PER_REQ);
      const op = this._host.resources.requestNativeStream({
        action: 'readFeaturePages',
        ...desc,
        pages: slice.map((r) => r.sel),
      });
      const onAbort = () => op.cancel();
      tile.abortController.signal.addEventListener('abort', onAbort, { once: true });
      try {
        const reply = await op.promise;
        if (reply.kind !== 'featurePages') {
          throw new Error('Unexpected native stream reply for readFeaturePages.');
        }
        for (let j = 0; j < reply.pages.length; j++) {
          decodedPages.push(reply.pages[j]!);
        }
      } catch {
        return { occlusionDirty: false, outlineDirty: false, styleDirty: false, failed: true };
      } finally {
        tile.abortController.signal.removeEventListener('abort', onAbort);
      }
    }

    let boundAny = false;
    let failedAny = false;
    for (let i = 0; i < requests.length; i++) {
      const req = requests[i]!;
      const key = pageBindingKey(req.isFine, req.sel.geometry, req.sel.page, req.sel.set);
      const allowedByPrefetch =
        allowedPrefetchSet !== undefined &&
        req.sel.set === allowedPrefetchSet &&
        this._host.doesGlobalTransformCoverModel(tile.reg.modelId);
      if (
        !tile.alive ||
        (!allowedByPrefetch &&
          !tile.styledGeometries.get(req.sel.geometry)?.has(req.sel.set) &&
          !tile.destructionBindings.get(req.sel.geometry)?.has(req.sel.set))
      ) {
        continue;
      }
      if (req.handle !== undefined && !this._host.pagePool.isPageAlive(req.handle)) {
        continue;
      }
      if (!skipResidencyCheck) {
        const stillResident = tile.reg
          .getResidentPagesForGeometry(req.sel.geometry)
          .some(
            (p) =>
              p.isFine === req.isFine &&
              p.pageIndex === req.sel.page &&
              p.clusterSlots === req.clusterSlots &&
              (req.handle === undefined || p.handle === undefined || p.handle === req.handle)
          );
        if (!stillResident) {
          continue;
        }
      }

      const decoded = decodedPages[i];
      if (decoded === undefined) {
        failedAny = true;
        continue;
      }
      const updates: { slot: number; featureMeta: number; featureDataByteOffset: number }[] = [];
      const spans: { word: number; length: number }[] = [];

      if (decoded.bytes !== undefined) {
        let clusterMap: Map<number, DecodedClusterFeatureBinding>;
        try {
          clusterMap = this._host.pool.ingestDecodedMzftPage(
            decoded.bytes,
            decoded.version,
            decoded.localCount
          );
        } catch {
          failedAny = true;
          continue;
        }
        const usedClusterIds = new Set<number>();
        for (let localCluster = 0; localCluster < req.clusterSlots.length; localCluster++) {
          const binding = clusterMap.get(localCluster);
          if (binding !== undefined) {
            usedClusterIds.add(localCluster);
            updates.push({
              slot: req.clusterSlots[localCluster]!,
              featureMeta: binding.featureMeta,
              featureDataByteOffset: binding.featureDataByteOffset,
            });
            if (binding.poolSpanLength > 0) {
              spans.push({ word: binding.poolSpanWord, length: binding.poolSpanLength });
            }
          } else {
            const fallbackMeta = NaniteFeatureStylePool.encodeConstantMeta(decoded.constantLocalId);
            updates.push({
              slot: req.clusterSlots[localCluster]!,
              featureMeta: fallbackMeta,
              featureDataByteOffset: 0,
            });
          }
        }
        for (const [cid, binding] of clusterMap) {
          if (!usedClusterIds.has(cid) && binding.poolSpanLength > 0) {
            this._host.pool.freeSpan(binding.poolSpanWord, binding.poolSpanLength);
          }
        }
      } else {
        const constantMeta = NaniteFeatureStylePool.encodeConstantMeta(decoded.constantLocalId);
        if (constantMeta !== 0) {
          for (let localCluster = 0; localCluster < req.clusterSlots.length; localCluster++) {
            updates.push({
              slot: req.clusterSlots[localCluster]!,
              featureMeta: constantMeta,
              featureDataByteOffset: 0,
            });
          }
        }
      }

      if (req.handle !== undefined && !this._host.pagePool.isPageAlive(req.handle)) {
        for (const span of spans) {
          this._host.pool.freeSpan(span.word, span.length);
        }
        continue;
      }

      if (updates.length > 0) {
        const wrote = this._host.pagePool.writeClusterFeatureBindings(updates, req.handle);
        if (!wrote) {
          for (const span of spans) {
            this._host.pool.freeSpan(span.word, span.length);
          }
          continue;
        }
      }
      const prevBound = tile.boundPages.get(key);
      if (prevBound !== undefined) {
        for (const span of prevBound.spans) {
          this._host.pool.freeSpan(span.word, span.length);
        }
      }
      tile.boundPages.set(key, {
        geometry: req.sel.geometry,
        set: req.sel.set,
        clusterSlots: req.clusterSlots,
        handle: req.handle,
        spans,
      });
      tile.reducedPages.delete(key);
      if (
        tile.transformActive &&
        req.sel.set === tile.transformSet &&
        this._host.getTransformPass() !== undefined
      ) {
        this.enqueuePageForReduce(tile, key, req.sel.geometry, req.clusterSlots, req.handle);
      }
      boundAny = true;
    }

    let tileHasHolePatches = tile.destroyedFeatures.size !== 0;
    if (notifyAsync && boundAny) {
      for (const bucket of tile.featurePatches.values()) {
        if (bucket.patch.show === false || (bucket.patch.alpha !== undefined && bucket.patch.alpha < 1)) {
          tileHasHolePatches = true;
          break;
        }
      }
    }
    const outcome: StyleMutationOutcome =
      notifyAsync && boundAny && !tileHasHolePatches
        ? {
            occlusionDirty: false,
            outlineDirty: this._host.pool.hasActiveOutlines,
            styleDirty: false,
            reselectOnly: true,
          }
        : {
            occlusionDirty: boundAny,
            outlineDirty: boundAny && this._host.pool.hasActiveOutlines,
            styleDirty: boundAny,
          };
    if (notifyAsync && boundAny) {
      this._host.onAsyncMutation(outcome);
    }
    return { ...outcome, failed: failedAny };
  }
}
