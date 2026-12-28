import {
  FEATURE_MATERIAL_OPAQUE,
  FEATURE_MATERIAL_TRANSLUCENT,
} from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type { NormalizedModelFeatureTransform } from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NaniteFeatureStylePool, ResolvedGpuStyle } from './NaniteFeatureStylePool.js';
import type { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import type { NanitePagePool, ResidentPageHandle } from './NanitePagePool.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import type { NaniteStyleCatalogFetcher } from './NaniteStyleCatalogFetcher.js';
import {
  collectManualTransforms,
  estimateManualTransformRadius,
  hasAnyResolvedOverride,
  hasTileManualTransforms,
  manualTransformSignature,
  matricesNearlyEqual,
  matrix4MaxLinearScale,
  mergeLayers,
  releaseComponentGpuResources,
  releaseExtraPlacementTransforms,
  releaseOwnFeatureMap,
  releaseVirtualPlacementTransforms,
  type ExtraPlacementTransformState,
  type FeaturePatchBucket,
  type StyleMutationOutcome,
  type TileStyleRecord,
  type VirtualPlacementTransformState,
} from './NaniteStyleTypes.js';

export interface StyleCommitterHost {
  readonly pool: NaniteFeatureStylePool;
  readonly pagePool: NanitePagePool;
  readonly scene: NaniteSceneTable;
  readonly catalogFetcher: NaniteStyleCatalogFetcher;
  getNextFrameSerial(): number;
  getTransformPass(): NaniteFeatureTransformPass | undefined;
  doesCustomProgramCoverModel(modelId: number): boolean;
  doesExplodeCoverModel(modelId: number): boolean;
  adjustActiveTransformTileCount(delta: number): void;
  adjustDynamicGlassCount(delta: number): void;
}

interface TransformCommitFlags {
  occlusionDirty: boolean;
  styleDirty: boolean;
  readonly liveWantsExplode: boolean;
}

/**
 * Reconciles GPU transform tables, virtual/extra placement aliases, tile-wide shared feature maps,
 * and per-component GPU routing flags synchronously inside a frame commit.
 */
export function commitTileChangesSync(
  host: StyleCommitterHost,
  tile: TileStyleRecord,
  dirtyComponents: ReadonlySet<number>
): StyleMutationOutcome {
  const frameSerial = host.getNextFrameSerial();
  const effectiveDirty = new Set<number>(dirtyComponents);

  // Stage 1: Reconcile per-feature GPU transform tables & multi-placement virtual/extra slots.
  const transformFlags = _reconcileTileTransformPass(host, tile, effectiveDirty);
  let occlusionDirty = transformFlags.occlusionDirty;
  let outlineDirty = false;
  let styleDirty = transformFlags.styleDirty;
  let reselectOnly = false;

  // Stage 2: Rebuild styledGeometries index & tile-level shared feature maps.
  const { tileWideBySet, compScopedByComp } = _rebuildStyledGeometriesAndSharedMaps(
    host.pool,
    tile,
    frameSerial
  );

  // Stage 3: Reconcile each dirty component's GPU style record, feature map, and routing flags.
  const compFlags = _reconcileDirtyComponents(
    host,
    tile,
    effectiveDirty,
    tileWideBySet,
    compScopedByComp,
    transformFlags.liveWantsExplode,
    frameSerial
  );
  occlusionDirty ||= compFlags.occlusionDirty;
  outlineDirty ||= compFlags.outlineDirty;
  styleDirty ||= compFlags.styleDirty;
  reselectOnly ||= compFlags.reselectOnly;

  // Stage 4: Release unused MZFT page bindings and enqueue unreduced bound pages.
  host.catalogFetcher.releaseUnusedFeatureBindings(tile);
  if (tile.transformActive && host.getTransformPass() !== undefined) {
    for (const [key, bound] of tile.boundPages) {
      if (bound.set === tile.transformSet && !tile.reducedPages.has(key)) {
        if (bound.handle === undefined || host.pagePool.isPageAlive(bound.handle)) {
          host.catalogFetcher.enqueuePageForReduce(
            tile,
            key,
            bound.geometry,
            bound.clusterSlots,
            bound.handle
          );
        }
      }
    }
  }

  return { occlusionDirty, outlineDirty, styleDirty, ...(reselectOnly ? { reselectOnly: true } : {}) };
}

function _reconcileTileTransformPass(
  host: StyleCommitterHost,
  tile: TileStyleRecord,
  effectiveDirty: Set<number>
): TransformCommitFlags {
  const transformPass = host.getTransformPass();
  const liveWantsCustom = host.doesCustomProgramCoverModel(tile.reg.modelId);
  const liveWantsExplode = !liveWantsCustom && host.doesExplodeCoverModel(tile.reg.modelId);
  const liveHasManual = hasTileManualTransforms(tile);
  const liveWantsTransform =
    (liveWantsCustom || liveWantsExplode || liveHasManual) && tile.reg.featureDescriptor !== undefined;
  const nextTransformActive =
    liveWantsTransform &&
    tile.allCatalog !== null &&
    tile.allCatalog !== undefined &&
    transformPass !== undefined;

  let occlusionDirty = false;
  let styleDirty = false;

  if (nextTransformActive) {
    const cat = tile.allCatalog!;
    const manualOverrides = collectManualTransforms(tile, cat.set, cat.localCount);
    let tileMaxLocalR = 0;
    let tileMaxInstScale = 1;
    for (const comp of tile.compByIndex.values()) {
      const lr = comp.getLocalBoundRadius?.() ?? 0;
      if (lr > tileMaxLocalR) {
        tileMaxLocalR = lr;
      }
      const sc = matrix4MaxLinearScale(comp.modelMatrix);
      if (sc > tileMaxInstScale) {
        tileMaxInstScale = sc;
      }
    }
    let maxManual = 0;
    for (const tr of manualOverrides.values()) {
      const r = estimateManualTransformRadius(tr, tileMaxLocalR, tileMaxInstScale);
      if (r > maxManual) {
        maxManual = r;
      }
    }

    const preBounds = tile.precomputedBounds;
    const constLocalByGeom = cat.constantGeometryLocalIds;
    const canUseVirtualSlots =
      preBounds?.hasFeatureBounds === true &&
      preBounds.featureBoundsWords !== undefined &&
      constLocalByGeom !== undefined &&
      constLocalByGeom.size > 0;
    const plannedVirtuals: {
      readonly component: number;
      readonly geometry: number;
      readonly sourceLocalId: number;
      readonly virtualLocalId: number;
    }[] = [];
    const virtualCompSet = new Set<number>();
    if (tile.transformTableWordOffset === 0) {
      if (canUseVirtualSlots) {
        let nextVirtualSlot = cat.localCount;
        for (const [geom, compIndices] of tile.compsByGeom) {
          if (compIndices.length <= 1) {
            continue;
          }
          const sourceLocalId = constLocalByGeom.get(geom);
          if (sourceLocalId === undefined || sourceLocalId >= cat.localCount) {
            continue;
          }
          const repBinding = tile.compByIndex.get(compIndices[0]!);
          if (repBinding === undefined) {
            continue;
          }
          for (let i = 1; i < compIndices.length; i++) {
            const compIdx = compIndices[i]!;
            const binding = tile.compByIndex.get(compIdx);
            if (binding !== undefined && !matricesNearlyEqual(repBinding.modelMatrix, binding.modelMatrix)) {
              plannedVirtuals.push({
                component: compIdx,
                geometry: geom,
                sourceLocalId,
                virtualLocalId: nextVirtualSlot++,
              });
              virtualCompSet.add(compIdx);
            }
          }
        }
      }
    } else {
      for (const compIdx of tile.virtualPlacementTransforms.keys()) {
        virtualCompSet.add(compIdx);
      }
    }

    const catGeomSet = new Set<number>([...cat.constantGeometries, ...cat.pagedGeometries]);
    const neededExtraComps = new Set<number>();
    for (const [geom, compIndices] of tile.compsByGeom) {
      if (!catGeomSet.has(geom) || compIndices.length <= 1) {
        continue;
      }
      const repBinding = tile.compByIndex.get(compIndices[0]!);
      if (repBinding === undefined) {
        continue;
      }
      for (let i = 1; i < compIndices.length; i++) {
        const compIdx = compIndices[i]!;
        if (virtualCompSet.has(compIdx)) {
          continue;
        }
        const binding = tile.compByIndex.get(compIdx);
        if (binding !== undefined && !matricesNearlyEqual(repBinding.modelMatrix, binding.modelMatrix)) {
          neededExtraComps.add(compIdx);
        }
      }
    }
    for (const [compIdx, patch] of tile.componentPatches) {
      if (patch.transform !== undefined && tile.compByIndex.has(compIdx) && !virtualCompSet.has(compIdx)) {
        neededExtraComps.add(compIdx);
      }
    }
    for (const bucket of tile.featurePatches.values()) {
      if (
        bucket.scopedComponent !== undefined &&
        bucket.set === cat.set &&
        bucket.patch.transform !== undefined &&
        tile.compByIndex.has(bucket.scopedComponent) &&
        !virtualCompSet.has(bucket.scopedComponent)
      ) {
        neededExtraComps.add(bucket.scopedComponent);
      }
    }

    const wasActive = tile.transformActive;
    const wasExplodeActive = tile.explodeActive;
    const totalTransformSlots =
      tile.transformTableWordOffset === 0
        ? cat.localCount + plannedVirtuals.length
        : tile.transformLocalCount;
    let allocatedTable = 0;
    let allocatedHeader = 0;
    let tableWord = tile.transformTableWordOffset;
    let headerWord = tile.transformOnlyHeaderWordOffset;
    const newlyCreatedExtras: ExtraPlacementTransformState[] = [];
    const newlyCreatedVirtuals: VirtualPlacementTransformState[] = [];
    const extraManualMaps = new Map<number, Map<number, NormalizedModelFeatureTransform>>();
    for (const compIdx of neededExtraComps) {
      const compManual = collectManualTransforms(tile, cat.set, cat.localCount, compIdx);
      extraManualMaps.set(compIdx, compManual);
      const compBinding = tile.compByIndex.get(compIdx)!;
      const compLocalR = compBinding.getLocalBoundRadius?.() ?? tileMaxLocalR;
      const compScale = matrix4MaxLinearScale(compBinding.modelMatrix);
      for (const tr of compManual.values()) {
        const r = estimateManualTransformRadius(tr, compLocalR, compScale);
        if (r > maxManual) {
          maxManual = r;
        }
      }
    }

    try {
      if (tableWord === 0) {
        allocatedTable = host.pool.allocateTransformTable(totalTransformSlots);
        allocatedHeader = host.pool.allocateFeatureHeader(cat.localCount);
        tableWord = allocatedTable;
        headerWord = allocatedHeader;
        host.pool.updateFeatureHeader(headerWord, 0, tableWord, 0, cat.localCount);
        for (let v = 0; v < plannedVirtuals.length; v++) {
          const pv = plannedVirtuals[v]!;
          const vh = host.pool.allocateFeatureHeader(cat.localCount);
          const redirectFlag = (0x80000000 | (pv.virtualLocalId & 0x7fffffff)) >>> 0;
          host.pool.updateFeatureHeader(vh, 0, tableWord, redirectFlag, cat.localCount);
          newlyCreatedVirtuals.push({
            component: pv.component,
            geometry: pv.geometry,
            sourceLocalId: pv.sourceLocalId,
            virtualLocalId: pv.virtualLocalId,
            headerWordOffset: vh,
          });
        }
      }
      const geomComponents = tile.reg.components.filter((c) => catGeomSet.has(c.geometry));
      transformPass.ensureTile({
        modelId: tile.reg.modelId,
        localCount: totalTransformSlots,
        headerWordOffset: headerWord,
        transformTableWordOffset: tableWord,
        components: (geomComponents.length > 0 ? geomComponents : tile.reg.components).map((c) => ({
          component: c.component,
          modelMatrix: c.modelMatrix,
          materialClass: c.baseBlend ? FEATURE_MATERIAL_TRANSLUCENT : FEATURE_MATERIAL_OPAQUE,
        })),
      });
      for (let v = 0; v < newlyCreatedVirtuals.length; v++) {
        const vp = newlyCreatedVirtuals[v]!;
        tile.virtualPlacementTransforms.set(vp.component, vp);
      }
      if (!wasActive && preBounds?.hasFeatureBounds && preBounds.featureBoundsWords !== undefined) {
        const aliases =
          tile.virtualPlacementTransforms.size > 0
            ? Array.from(tile.virtualPlacementTransforms.values(), (vp) => ({
                sourceLocalId: vp.sourceLocalId,
                virtualLocalId: vp.virtualLocalId,
                compIndex: vp.component,
              }))
            : undefined;
        transformPass.setPrecomputedFeatureBounds(
          tile.reg.modelId,
          preBounds.featureBoundsWords,
          undefined,
          aliases
        );
      }
      if (!tile.precomputedBoundsNotified && preBounds?.hasFeatureBounds) {
        tile.precomputedBoundsNotified = true;
        tile.reg.onPrecomputedBoundsReady?.(preBounds);
      }

      if (tile.virtualPlacementTransforms.size > 0) {
        const hasAnyManual =
          manualOverrides.size > 0 || tile.componentPatches.size > 0 || tile.featurePatches.size > 0;
        if (hasAnyManual) {
          for (const vp of tile.virtualPlacementTransforms.values()) {
            const vpManual = collectManualTransforms(tile, cat.set, cat.localCount, vp.component);
            const tr = vpManual.get(vp.sourceLocalId);
            if (tr !== undefined) {
              manualOverrides.set(vp.virtualLocalId, tr);
              const compBinding = tile.compByIndex.get(vp.component);
              if (compBinding !== undefined) {
                const r = estimateManualTransformRadius(
                  tr,
                  compBinding.getLocalBoundRadius?.() ?? tileMaxLocalR,
                  matrix4MaxLinearScale(compBinding.modelMatrix)
                );
                if (r > maxManual) {
                  maxManual = r;
                }
              }
            }
          }
        }
      }

      for (const compIdx of neededExtraComps) {
        const binding = tile.compByIndex.get(compIdx);
        if (binding === undefined) {
          continue;
        }
        let extra = tile.extraPlacementTransforms.get(compIdx);
        if (extra === undefined) {
          const exTable = host.pool.allocateTransformTable(cat.localCount);
          let exHeader = 0;
          try {
            exHeader = host.pool.allocateFeatureHeader(cat.localCount);
          } catch (err) {
            host.pool.freeTransformTable(exTable, cat.localCount);
            throw err;
          }
          host.pool.updateFeatureHeader(exHeader, 0, exTable, 0, cat.localCount);
          extra = {
            key: `${tile.reg.modelId}:c${compIdx}`,
            component: compIdx,
            geometry: binding.geometry,
            transformTableWordOffset: exTable,
            transformOnlyHeaderWordOffset: exHeader,
            lastManualSignature: '',
          };
          newlyCreatedExtras.push(extra);
        }
        transformPass.ensureTile({
          key: extra.key,
          modelId: tile.reg.modelId,
          localCount: cat.localCount,
          headerWordOffset: extra.transformOnlyHeaderWordOffset,
          transformTableWordOffset: extra.transformTableWordOffset,
          components: [
            {
              component: binding.component,
              modelMatrix: binding.modelMatrix,
              materialClass: binding.baseBlend ? FEATURE_MATERIAL_TRANSLUCENT : FEATURE_MATERIAL_OPAQUE,
            },
          ],
        });
      }
      for (const ex of newlyCreatedExtras) {
        tile.extraPlacementTransforms.set(ex.component, ex);
        effectiveDirty.add(ex.component);
        if (preBounds?.hasFeatureBounds && preBounds.featureBoundsWords !== undefined) {
          transformPass.setPrecomputedFeatureBounds(ex.key, preBounds.featureBoundsWords, ex.component);
        } else {
          for (const bound of tile.boundPages.values()) {
            if (bound.geometry === ex.geometry && bound.set === cat.set && bound.clusterSlots.length > 0) {
              const exBatch: {
                clusterSlot: number;
                compIndex: number;
                ownerHandle?: ResidentPageHandle | undefined;
              }[] = new Array(bound.clusterSlots.length);
              for (let k = 0; k < bound.clusterSlots.length; k++) {
                exBatch[k] = {
                  clusterSlot: bound.clusterSlots[k]!,
                  compIndex: ex.component,
                  ownerHandle: bound.handle,
                };
              }
              transformPass.enqueueBoundClusters(ex.key, exBatch);
            }
          }
        }
      }
      for (const [compIdx, extra] of Array.from(tile.extraPlacementTransforms.entries())) {
        if (!neededExtraComps.has(compIdx)) {
          transformPass.removeTile(extra.key);
          if (extra.transformOnlyHeaderWordOffset !== 0) {
            host.pool.freeFeatureHeader(extra.transformOnlyHeaderWordOffset);
          }
          if (extra.transformTableWordOffset !== 0 && cat.localCount > 0) {
            host.pool.freeTransformTable(extra.transformTableWordOffset, cat.localCount);
          }
          tile.extraPlacementTransforms.delete(compIdx);
          effectiveDirty.add(compIdx);
          occlusionDirty = true;
        }
      }

      const sig = manualTransformSignature(manualOverrides);
      if (!wasActive || sig !== tile.lastManualSignature) {
        transformPass.setManualOverrides(tile.reg.modelId, manualOverrides);
        tile.lastManualSignature = sig;
        occlusionDirty = true;
      }
      for (const [compIdx, extra] of tile.extraPlacementTransforms) {
        const compManual = extraManualMaps.get(compIdx) ?? manualOverrides;
        const compSig = manualTransformSignature(compManual);
        const isNew = newlyCreatedExtras.includes(extra);
        if (!wasActive || isNew || compSig !== extra.lastManualSignature) {
          transformPass.setManualOverrides(extra.key, compManual);
          extra.lastManualSignature = compSig;
          occlusionDirty = true;
        }
      }
    } catch (error) {
      for (const vp of newlyCreatedVirtuals) {
        tile.virtualPlacementTransforms.delete(vp.component);
        host.pool.freeFeatureHeader(vp.headerWordOffset);
      }
      for (const ex of newlyCreatedExtras) {
        tile.extraPlacementTransforms.delete(ex.component);
        transformPass.removeTile(ex.key);
        host.pool.freeFeatureHeader(ex.transformOnlyHeaderWordOffset);
        host.pool.freeTransformTable(ex.transformTableWordOffset, cat.localCount);
      }
      if (!wasActive) {
        transformPass.removeTile(tile.reg.modelId);
      }
      if (allocatedHeader !== 0) {
        host.pool.freeFeatureHeader(allocatedHeader);
      }
      if (allocatedTable !== 0) {
        host.pool.freeTransformTable(allocatedTable, totalTransformSlots);
      }
      throw error;
    }

    tile.transformSet = cat.set;
    tile.transformLocalCount = totalTransformSlots;
    tile.transformBaseLocalCount = cat.localCount;
    tile.transformTableWordOffset = tableWord;
    tile.transformOnlyHeaderWordOffset = headerWord;
    tile.maxManualTranslate = maxManual;
    tile.explodeActive = liveWantsExplode;
    if (!wasActive || wasExplodeActive !== liveWantsExplode) {
      if (!wasActive) {
        tile.transformActive = true;
        host.adjustActiveTransformTileCount(1);
        tile.reg.onTransformActivationChanged?.(true, tile.precomputedBounds ?? undefined);
      }
      for (const comp of tile.compByIndex.keys()) {
        effectiveDirty.add(comp);
      }
      occlusionDirty = true;
    }
    styleDirty = true;
  } else if (tile.transformActive) {
    tile.transformActive = false;
    tile.explodeActive = false;
    host.adjustActiveTransformTileCount(-1);
    tile.reg.onTransformActivationChanged?.(false, undefined);
    transformPass?.removeTile(tile.reg.modelId);
    releaseExtraPlacementTransforms(host.pool, transformPass, tile);
    releaseVirtualPlacementTransforms(host.pool, tile);
    if (tile.transformTableWordOffset !== 0) {
      host.pool.freeTransformTable(tile.transformTableWordOffset, tile.transformLocalCount);
      tile.transformTableWordOffset = 0;
    }
    if (tile.transformOnlyHeaderWordOffset !== 0) {
      host.pool.freeFeatureHeader(tile.transformOnlyHeaderWordOffset);
      tile.transformOnlyHeaderWordOffset = 0;
    }
    tile.transformLocalCount = 0;
    tile.transformBaseLocalCount = 0;
    tile.maxManualTranslate = 0;
    tile.lastManualSignature = '';
    tile.reducedPages.clear();
    for (const comp of tile.compByIndex.keys()) {
      effectiveDirty.add(comp);
    }
    occlusionDirty = true;
    styleDirty = true;
  }

  return { occlusionDirty, styleDirty, liveWantsExplode };
}

function _rebuildStyledGeometriesAndSharedMaps(
  pool: NaniteFeatureStylePool,
  tile: TileStyleRecord,
  frameSerial: number
): {
  readonly tileWideBySet: Map<number, Map<number, FeaturePatchBucket>>;
  readonly compScopedByComp: Map<number, Map<string, FeaturePatchBucket>>;
} {
  tile.styledGeometries.clear();
  const addStyledGeom = (geom: number, set: number) => {
    let s = tile.styledGeometries.get(geom);
    if (s === undefined) {
      s = new Set([set]);
      tile.styledGeometries.set(geom, s);
    }
  };

  if (tile.transformActive && tile.allCatalog !== null && tile.allCatalog !== undefined) {
    for (const g of tile.allCatalog.constantGeometries) {
      addStyledGeom(g, tile.transformSet);
    }
    for (const g of tile.allCatalog.pagedGeometries) {
      addStyledGeom(g, tile.transformSet);
    }
  }

  const tileWideBySet = new Map<number, Map<number, FeaturePatchBucket>>();
  const compScopedByComp = new Map<number, Map<string, FeaturePatchBucket>>();

  const visualBuckets =
    tile.destroyedFeatures.size === 0 ? tile.featurePatches : new Map(tile.featurePatches);

  for (const [key, mask] of tile.destroyedFeatures) {
    if (!visualBuckets.has(key)) {
      visualBuckets.set(key, { ...mask, patch: {} });
    }
  }

  for (const [key, bucket] of visualBuckets) {
    if (!tile.destroyedFeatures.has(key) && !hasAnyResolvedOverride(bucket.patch)) {
      continue;
    }
    const localId = Number(key.split(':').at(-1));
    if (bucket.scopedComponent !== undefined) {
      let map = compScopedByComp.get(bucket.scopedComponent);
      if (map === undefined) {
        map = new Map();
        compScopedByComp.set(bucket.scopedComponent, map);
      }
      map.set(`${bucket.set}:${localId}`, bucket);
      if (bucket.scopedGeometry !== undefined) {
        addStyledGeom(bucket.scopedGeometry, bucket.set);
      }
    } else {
      let setMap = tileWideBySet.get(bucket.set);
      if (setMap === undefined) {
        setMap = new Map();
        tileWideBySet.set(bucket.set, setMap);
      }
      setMap.set(localId, bucket);
      for (const g of bucket.constantGeometries) {
        addStyledGeom(g, bucket.set);
      }
      for (const g of bucket.pagedGeometries) {
        addStyledGeom(g, bucket.set);
      }
    }
  }

  for (const [set, shared] of Array.from(tile.sharedMaps.entries())) {
    if (!tileWideBySet.has(set)) {
      for (const entry of shared.entries.values()) {
        pool.releaseOutlineGroup(entry.outlineGroupId);
        pool.freeStyleRecord(entry.wordOffset);
      }
      pool.freeFeatureHeader(shared.headerWordOffset);
      pool.freeSpan(shared.wordOffset, shared.localCount);
      tile.sharedMaps.delete(set);
    }
  }
  for (const [set, localMap] of tileWideBySet) {
    const sample = localMap.values().next().value!;
    let shared = tile.sharedMaps.get(set);
    if (shared === undefined) {
      const wordOffset = pool.allocateFeatureMap(sample.localCount);
      const headerWordOffset = pool.allocateFeatureHeader(sample.localCount);
      shared = { wordOffset, headerWordOffset, localCount: sample.localCount, entries: new Map() };
      tile.sharedMaps.set(set, shared);
    }
    pool.updateFeatureHeader(
      shared.headerWordOffset,
      shared.wordOffset,
      tile.transformTableWordOffset,
      0,
      shared.localCount
    );
    for (const [localId, entry] of Array.from(shared.entries.entries())) {
      if (!localMap.has(localId)) {
        pool.setFeatureMapEntry(shared.wordOffset, localId, 0);
        pool.releaseOutlineGroup(entry.outlineGroupId);
        pool.freeStyleRecord(entry.wordOffset);
        shared.entries.delete(localId);
      }
    }
    for (const [localId, bucket] of localMap) {
      const merged: ResolvedGpuStyle = {
        ...mergeLayers(tile.modelPatch, undefined, bucket.patch),
        destroyed: tile.destroyedFeatures.has(`t:${set}:${localId}`),
      };
      let entry = shared.entries.get(localId);
      const prevOutline = entry?.outlineGroupId ?? 0;
      const nextOutline =
        merged.outline !== undefined && merged.show !== false && !merged.destroyed
          ? pool.acquireOutlineGroup(merged.outline)
          : 0;
      if (prevOutline > 0) {
        pool.releaseOutlineGroup(prevOutline);
      }
      if (entry === undefined) {
        const recOff = pool.allocateStyleRecord();
        entry = { wordOffset: recOff, outlineGroupId: nextOutline };
        shared.entries.set(localId, entry);
        pool.setFeatureMapEntry(shared.wordOffset, localId, recOff);
      } else {
        entry.outlineGroupId = nextOutline;
      }
      pool.writeStyleRecord(entry.wordOffset, merged, nextOutline, frameSerial);
    }
  }

  return { tileWideBySet, compScopedByComp };
}

function _reconcileDirtyComponents(
  host: StyleCommitterHost,
  tile: TileStyleRecord,
  effectiveDirty: ReadonlySet<number>,
  tileWideBySet: ReadonlyMap<number, ReadonlyMap<number, FeaturePatchBucket>>,
  compScopedByComp: ReadonlyMap<number, ReadonlyMap<string, FeaturePatchBucket>>,
  liveWantsExplode: boolean,
  frameSerial: number
): {
  readonly occlusionDirty: boolean;
  readonly outlineDirty: boolean;
  readonly styleDirty: boolean;
  readonly reselectOnly: boolean;
} {
  let occlusionDirty = false;
  let outlineDirty = false;
  let styleDirty = false;
  let reselectOnly = false;

  const tileVis = tile.reg.isVisible();
  const hasTileTransform = tile.transformActive && tile.transformTableWordOffset !== 0;
  const catGeomSet =
    hasTileTransform && tile.allCatalog !== null && tile.allCatalog !== undefined
      ? new Set<number>([...tile.allCatalog.constantGeometries, ...tile.allCatalog.pagedGeometries])
      : undefined;

  for (const compIdx of effectiveDirty) {
    const binding = tile.compByIndex.get(compIdx);
    if (binding === undefined) {
      continue;
    }
    const hasCompTransform =
      hasTileTransform && (catGeomSet === undefined || catGeomSet.has(binding.geometry));
    const compPatch = tile.componentPatches.get(compIdx);
    const scopedMap = compScopedByComp.get(compIdx);

    let activeSet: number | undefined;
    let activeLocalCount = 0;
    const geomSets = tile.styledGeometries.get(binding.geometry);
    if (geomSets !== undefined && geomSets.size > 0) {
      activeSet = geomSets.values().next().value!;
      const shared = tile.sharedMaps.get(activeSet);
      if (shared !== undefined) {
        activeLocalCount = shared.localCount;
      }
    }
    if (scopedMap !== undefined && scopedMap.size > 0) {
      const first = scopedMap.values().next().value!;
      activeSet = first.set;
      activeLocalCount = Math.max(activeLocalCount, first.localCount);
    }

    const effectiveFeatures = new Map<number, ResolvedGpuStyle>();
    if (activeSet !== undefined) {
      const tileSetMap = tileWideBySet.get(activeSet);
      if (tileSetMap !== undefined) {
        for (const [localId, bucket] of tileSetMap) {
          if (
            bucket.constantGeometries.includes(binding.geometry) ||
            bucket.pagedGeometries.includes(binding.geometry)
          ) {
            effectiveFeatures.set(localId, mergeLayers(tile.modelPatch, compPatch, bucket.patch));
          }
        }
      }
      if (scopedMap !== undefined) {
        for (const [k, bucket] of scopedMap) {
          if (bucket.set !== activeSet) {
            continue;
          }
          const localId = Number(k.split(':')[1]);
          const tileBucket = tileSetMap?.get(localId);
          effectiveFeatures.set(
            localId,
            mergeLayers(tile.modelPatch, compPatch, tileBucket?.patch, bucket.patch)
          );
        }
      }
    }

    const componentDestroyed = tile.destroyedComponents.has(compIdx);
    if (activeSet !== undefined && tile.destroyedFeatures.size !== 0) {
      for (const [localId, resolved] of effectiveFeatures) {
        if (
          tile.destroyedFeatures.has(`t:${activeSet}:${localId}`) ||
          tile.destroyedFeatures.has(`c:${compIdx}:${activeSet}:${localId}`)
        ) {
          effectiveFeatures.set(localId, { ...resolved, destroyed: true });
        }
      }
    }

    const instStyle: ResolvedGpuStyle = {
      ...mergeLayers(tile.modelPatch, compPatch),
      destroyed: componentDestroyed,
    };
    const hasInstOverride = hasAnyResolvedOverride(instStyle);
    const hasFeatureOverride = effectiveFeatures.size > 0;

    let state = tile.compGpu.get(compIdx);
    if (!hasInstOverride && !hasFeatureOverride && !hasCompTransform) {
      tile.reg.onComponentStyleOverrideChanged?.(compIdx, false);
      if (state !== undefined) {
        if (state.needsGlass) {
          host.adjustDynamicGlassCount(-1);
        }
        if (state.lastHasOutline || state.lastHasOutlineXray) {
          outlineDirty = true;
        }
        const baseVis = binding.baseVisible !== false;
        const hlodVis = tile.reg.isComponentHlodVisible?.(compIdx) ?? true;
        if (
          state.effectiveVisible !== baseVis ||
          state.lastBlend !== binding.baseBlend ||
          state.lastAlphaZero !== !(binding.baseAlpha > 0) ||
          state.lastMixed ||
          state.lastHasFeatureStyle ||
          state.lastHasFeatureTransform ||
          state.lastHasInstStyle
        ) {
          occlusionDirty = true;
        }
        styleDirty = true;
        releaseComponentGpuResources(host.pool, state);
        tile.compGpu.delete(compIdx);
        const handle = binding.getActiveInstance();
        if (handle !== undefined) {
          host.scene.setInstanceVisible(handle, tileVis && baseVis && hlodVis);
          host.scene.setInstanceStyleState(handle, {
            blend: binding.baseBlend,
            alphaZero: !(binding.baseAlpha > 0),
            mixedTranslucent: false,
            hasInstanceStyle: false,
            instStyleWordOffset: 0,
            hasFeatureStyle: false,
            hasFeatureTransform: false,
            hasExplodeTransform: false,
            featureMapWordOffset: 0,
            hasOutline: false,
            hasOutlineXray: false,
          });
        }
      }
      continue;
    }

    tile.reg.onComponentStyleOverrideChanged?.(compIdx, true);

    if (state === undefined) {
      state = {
        instStyleWordOffset: 0,
        instOutlineGroupId: 0,
        ownMapWordOffset: 0,
        ownHeaderWordOffset: 0,
        ownMapLocalCount: 0,
        ownStyleEntries: new Map(),
        effectiveVisible: binding.baseVisible !== false,
        needsGlass: false,
        usesOwnMap: false,
        lastBlend: binding.baseBlend,
        lastAlphaZero: !(binding.baseAlpha > 0),
        lastMixed: false,
        lastHasInstStyle: false,
        lastHasFeatureStyle: false,
        lastHasFeatureTransform: false,
        lastHasExplodeTransform: false,
        lastHasDynNodeBounds: false,
        lastMapWordOffset: 0,
        lastHasOutline: false,
        lastHasOutlineXray: false,
      };
      tile.compGpu.set(compIdx, state);
    }

    const prevInstOutline = state.instOutlineGroupId;
    const nextInstOutline =
      instStyle.outline !== undefined && instStyle.show !== false && !instStyle.destroyed
        ? host.pool.acquireOutlineGroup(instStyle.outline)
        : 0;
    if (prevInstOutline > 0) {
      host.pool.releaseOutlineGroup(prevInstOutline);
    }
    state.instOutlineGroupId = nextInstOutline;

    if (hasInstOverride) {
      if (state.instStyleWordOffset === 0) {
        state.instStyleWordOffset = host.pool.allocateStyleRecord();
      }
      host.pool.writeStyleRecord(state.instStyleWordOffset, instStyle, nextInstOutline, frameSerial);
    } else if (state.instStyleWordOffset !== 0) {
      host.pool.freeStyleRecord(state.instStyleWordOffset);
      state.instStyleWordOffset = 0;
    }

    const extraPlacement = tile.extraPlacementTransforms.get(compIdx);
    const virtualPlacement = tile.virtualPlacementTransforms.get(compIdx);
    const compTransformTableWord =
      extraPlacement !== undefined
        ? extraPlacement.transformTableWordOffset
        : tile.transformTableWordOffset;
    const compTransformFlags =
      virtualPlacement !== undefined
        ? (0x80000000 | (virtualPlacement.virtualLocalId & 0x7fffffff)) >>> 0
        : 0;
    const needsOwnMap =
      hasFeatureOverride &&
      (compPatch !== undefined ||
        (scopedMap !== undefined && scopedMap.size > 0) ||
        extraPlacement !== undefined ||
        !tile.sharedMaps.has(activeSet!));

    let headerWordOffset = 0;
    if (hasFeatureOverride) {
      if (needsOwnMap) {
        if (state.ownMapWordOffset === 0 || state.ownMapLocalCount < activeLocalCount) {
          releaseOwnFeatureMap(host.pool, state);
          state.ownMapWordOffset = host.pool.allocateFeatureMap(activeLocalCount);
          state.ownHeaderWordOffset = host.pool.allocateFeatureHeader(activeLocalCount);
          state.ownMapLocalCount = activeLocalCount;
        }
        host.pool.updateFeatureHeader(
          state.ownHeaderWordOffset,
          state.ownMapWordOffset,
          compTransformTableWord,
          compTransformFlags,
          state.ownMapLocalCount
        );
        for (const [localId, entry] of Array.from(state.ownStyleEntries.entries())) {
          if (!effectiveFeatures.has(localId)) {
            host.pool.setFeatureMapEntry(state.ownMapWordOffset, localId, 0);
            host.pool.releaseOutlineGroup(entry.outlineGroupId);
            host.pool.freeStyleRecord(entry.wordOffset);
            state.ownStyleEntries.delete(localId);
          }
        }
        for (const [localId, resolved] of effectiveFeatures) {
          let entry = state.ownStyleEntries.get(localId);
          const prevG = entry?.outlineGroupId ?? 0;
          const nextG =
            resolved.outline !== undefined && resolved.show !== false && !resolved.destroyed
              ? host.pool.acquireOutlineGroup(resolved.outline)
              : 0;
          if (prevG > 0) {
            host.pool.releaseOutlineGroup(prevG);
          }
          if (entry === undefined) {
            const off = host.pool.allocateStyleRecord();
            entry = { wordOffset: off, outlineGroupId: nextG };
            state.ownStyleEntries.set(localId, entry);
            host.pool.setFeatureMapEntry(state.ownMapWordOffset, localId, off);
          } else {
            entry.outlineGroupId = nextG;
          }
          host.pool.writeStyleRecord(entry.wordOffset, resolved, nextG, frameSerial);
        }
        headerWordOffset = state.ownHeaderWordOffset;
        state.usesOwnMap = true;
      } else {
        releaseOwnFeatureMap(host.pool, state);
        const shared = tile.sharedMaps.get(activeSet!)!;
        if (virtualPlacement !== undefined) {
          host.pool.updateFeatureHeader(
            virtualPlacement.headerWordOffset,
            shared.wordOffset,
            compTransformTableWord,
            compTransformFlags,
            shared.localCount
          );
          headerWordOffset = virtualPlacement.headerWordOffset;
        } else {
          headerWordOffset = shared.headerWordOffset;
        }
        state.usesOwnMap = false;
      }
    } else {
      releaseOwnFeatureMap(host.pool, state);
      state.usesOwnMap = false;
      if (hasCompTransform) {
        if (virtualPlacement !== undefined) {
          host.pool.updateFeatureHeader(
            virtualPlacement.headerWordOffset,
            0,
            compTransformTableWord,
            compTransformFlags,
            tile.transformBaseLocalCount || tile.transformLocalCount
          );
          headerWordOffset = virtualPlacement.headerWordOffset;
        } else {
          headerWordOffset =
            extraPlacement !== undefined
              ? extraPlacement.transformOnlyHeaderWordOffset
              : tile.transformOnlyHeaderWordOffset;
        }
      }
    }

    const baseEffAlpha = instStyle.alpha ?? (binding.baseBlend ? binding.baseAlpha : 1.0);
    const instBlend =
      instStyle.alpha !== undefined ? baseEffAlpha > 0 && baseEffAlpha < 1 : binding.baseBlend;
    const instAlphaZero = baseEffAlpha <= 0;
    let anyFeatureVisible = false;
    let anyFeatureOpaque = false;
    let anyFeatureGlass = false;
    let anyFeatureHiddenOrZero = false;
    let anyOutline = nextInstOutline > 0;
    let anyOutlineXray = nextInstOutline > 0 && instStyle.outline?.xray === true;

    for (const resolved of effectiveFeatures.values()) {
      const fShow = resolved.show !== false && !resolved.destroyed;
      const fAlpha = resolved.alpha ?? baseEffAlpha;
      if (!fShow || fAlpha <= 0) {
        anyFeatureHiddenOrZero = true;
        continue;
      }
      anyFeatureVisible = true;
      if (fAlpha < 1) {
        anyFeatureGlass = true;
      } else {
        anyFeatureOpaque = true;
      }
      if (resolved.outline !== undefined) {
        anyOutline = true;
        if (resolved.outline.xray) {
          anyOutlineXray = true;
        }
      }
    }

    const defaultShow = binding.baseVisible !== false;
    const instShown = instStyle.show === undefined ? defaultShow : instStyle.show !== false;
    const effectiveVisible = !componentDestroyed && (instShown || anyFeatureVisible);
    const mixedTranslucent =
      hasFeatureOverride &&
      ((!instBlend && anyFeatureGlass) ||
        (instBlend && anyFeatureOpaque) ||
        (instAlphaZero && (anyFeatureOpaque || anyFeatureGlass)));

    const prevEffectiveVis = state.effectiveVisible;
    const prevNeedsGlass = state.needsGlass;
    const nextNeedsGlass = tileVis && effectiveVisible && (instBlend || mixedTranslucent);

    const hasTileExplode = hasCompTransform && liveWantsExplode;
    const hasTileDynNodeBounds =
      hasCompTransform && extraPlacement === undefined && tile.precomputedBounds?.hasNodeRefit === true;
    const isPureGlassOnlyChange =
      binding.baseBlend &&
      instBlend &&
      state.lastBlend &&
      !mixedTranslucent &&
      !state.lastMixed &&
      state.lastAlphaZero === instAlphaZero &&
      !hasCompTransform &&
      !state.lastHasFeatureTransform &&
      !hasTileExplode &&
      !state.lastHasExplodeTransform &&
      !hasTileDynNodeBounds &&
      !state.lastHasDynNodeBounds;
    if (isPureGlassOnlyChange) {
      if (prevEffectiveVis !== effectiveVisible) {
        reselectOnly = true;
      }
    } else if (
      prevEffectiveVis !== effectiveVisible ||
      state.lastBlend !== instBlend ||
      state.lastAlphaZero !== instAlphaZero ||
      state.lastMixed !== mixedTranslucent ||
      anyFeatureHiddenOrZero ||
      hasFeatureOverride !== state.lastHasFeatureStyle ||
      hasCompTransform !== state.lastHasFeatureTransform ||
      hasTileExplode !== state.lastHasExplodeTransform ||
      hasTileDynNodeBounds !== state.lastHasDynNodeBounds ||
      hasFeatureOverride
    ) {
      occlusionDirty = true;
    }
    if (state.lastHasOutline !== anyOutline || state.lastHasOutlineXray !== anyOutlineXray) {
      outlineDirty = true;
    }
    styleDirty = true;

    state.effectiveVisible = effectiveVisible;
    state.lastBlend = instBlend;
    state.lastAlphaZero = instAlphaZero;
    state.lastMixed = mixedTranslucent;
    state.lastHasInstStyle = hasInstOverride;
    state.lastHasFeatureStyle = hasFeatureOverride;
    state.lastHasFeatureTransform = hasCompTransform;
    state.lastHasExplodeTransform = hasTileExplode;
    state.lastHasDynNodeBounds = hasTileDynNodeBounds;
    state.lastMapWordOffset = headerWordOffset;
    state.lastHasOutline = anyOutline;
    state.lastHasOutlineXray = anyOutlineXray;

    if (nextNeedsGlass !== prevNeedsGlass) {
      host.adjustDynamicGlassCount(nextNeedsGlass ? 1 : -1);
      state.needsGlass = nextNeedsGlass;
    }

    const handle = binding.getActiveInstance();
    if (handle !== undefined) {
      const hlodVis = tile.reg.isComponentHlodVisible?.(compIdx) ?? true;
      host.scene.setInstanceVisible(handle, tileVis && effectiveVisible && hlodVis);
      host.scene.setInstanceStyleState(handle, {
        blend: instBlend,
        alphaZero: instAlphaZero,
        mixedTranslucent,
        hasInstanceStyle: hasInstOverride,
        instStyleWordOffset: state.instStyleWordOffset,
        hasFeatureStyle: hasFeatureOverride,
        hasFeatureTransform: hasCompTransform,
        hasExplodeTransform: hasTileExplode,
        hasDynNodeBounds: hasTileDynNodeBounds,
        featureMapWordOffset: headerWordOffset,
        hasOutline: anyOutline,
        hasOutlineXray: anyOutlineXray,
      });
    }
  }

  return { occlusionDirty, outlineDirty, styleDirty, reselectOnly };
}
