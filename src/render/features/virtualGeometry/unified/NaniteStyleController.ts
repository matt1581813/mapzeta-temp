import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type {
  DecodedFeaturePage,
  FeatureDescriptor,
  FeaturePageSelector,
  FeatureTargetQuery,
} from '../../../../shared/nanite/NativeStream.js';
import type {
  ModelColorMode,
  NormalizedModelFeatureStyleEntry,
  NormalizedModelFeatureStylePatch,
  NormalizedModelHighlightStyle,
  NormalizedModelOutlineStyle,
  NormalizedModelStyleTarget,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NanitePagePool } from './NanitePagePool.js';
import type { NaniteInstanceHandle, NaniteSceneTable } from './NaniteSceneTable.js';
import { NaniteFeatureStylePool, type ResolvedGpuStyle } from './NaniteFeatureStylePool.js';

export interface StyleComponentBinding {
  readonly component: number;
  readonly geometry: number;
  readonly baseBlend: boolean;
  readonly baseAlpha: number;
  getActiveInstance(): NaniteInstanceHandle | undefined;
}

export interface StyleResidentPageInfo {
  readonly isFine: boolean;
  readonly geometry: number;
  readonly pageIndex: number;
  readonly clusterSlots: Uint32Array;
}

export interface StyleTileRegistration {
  readonly modelId: number;
  readonly featureDescriptor: FeatureDescriptor | undefined;
  readonly components: readonly StyleComponentBinding[];
  isVisible(): boolean;
  getResidentPagesForGeometry(geometry: number): readonly StyleResidentPageInfo[];
}

interface StoredStyleLayer {
  show?: boolean | undefined;
  color?: readonly [number, number, number] | undefined;
  colorMode?: ModelColorMode | undefined;
  alpha?: number | undefined;
  highlight?: NormalizedModelHighlightStyle | undefined;
  outline?: NormalizedModelOutlineStyle | undefined;
}

interface BoundFeaturePage {
  readonly clusterSlots: Uint32Array;
  readonly spans: readonly { readonly word: number; readonly length: number }[];
}

interface ComponentGpuState {
  instStyleWordOffset: number;
  instOutlineGroupId: number;
  ownMapWordOffset: number;
  ownMapLocalCount: number;
  ownStyleEntries: Map<number, { wordOffset: number; outlineGroupId: number }>;
  effectiveVisible: boolean;
  needsGlass: boolean;
  usesOwnMap: boolean;
  lastBlend: boolean;
  lastAlphaZero: boolean;
  lastMixed: boolean;
  lastHasInstStyle: boolean;
  lastHasFeatureStyle: boolean;
  lastMapWordOffset: number;
  lastHasOutline: boolean;
  lastHasOutlineXray: boolean;
}

interface FeaturePatchBucket {
  readonly set: number;
  readonly localCount: number;
  readonly patch: StoredStyleLayer;
  readonly constantComponents: readonly number[];
  readonly constantGeometries: readonly number[];
  readonly pagedGeometries: readonly number[];
  readonly scopedComponent: number | undefined;
  readonly scopedGeometry: number | undefined;
}

interface TileStyleRecord {
  readonly reg: StyleTileRegistration;
  readonly compByIndex: Map<number, StyleComponentBinding>;
  readonly compsByGeom: Map<number, number[]>;
  modelPatch: StoredStyleLayer | undefined;
  readonly componentPatches: Map<number, StoredStyleLayer>;
  /** key = tile-wide `t:${set}:${localId}` or component-scoped `c:${comp}:${set}:${localId}`. */
  readonly featurePatches: Map<string, FeaturePatchBucket>;
  readonly compGpu: Map<number, ComponentGpuState>;
  /** Shared tile-level feature map per set (set -> map metadata). */
  readonly sharedMaps: Map<
    number,
    {
      wordOffset: number;
      localCount: number;
      entries: Map<number, { wordOffset: number; outlineGroupId: number }>;
    }
  >;
  readonly styledGeometries: Map<number, Set<number>>; // geometry -> active MZFT sets
  readonly boundPages: Map<string, BoundFeaturePage>; // `${isFine?'f':'b'}:${geom}:${page}:${set}`
  readonly inflightPages: Set<string>;
  readonly abortController: AbortController;
  alive: boolean;
}

function isLayerEmpty(layer: StoredStyleLayer): boolean {
  return (
    layer.show === undefined &&
    layer.color === undefined &&
    layer.colorMode === undefined &&
    layer.alpha === undefined &&
    layer.highlight === undefined &&
    layer.outline === undefined
  );
}

function applyPatchToLayer(
  existing: StoredStyleLayer | undefined,
  patch: NormalizedModelFeatureStylePatch | null
): StoredStyleLayer | undefined {
  if (patch === null) {
    return undefined;
  }
  const next: StoredStyleLayer = existing === undefined ? {} : { ...existing };
  if (patch.show !== undefined) {
    next.show = patch.show === null ? undefined : patch.show;
  }
  if (patch.color !== undefined) {
    next.color = patch.color === null ? undefined : patch.color;
  }
  if (patch.colorMode !== undefined) {
    next.colorMode = patch.colorMode === null ? undefined : patch.colorMode;
  }
  if (patch.alpha !== undefined) {
    next.alpha = patch.alpha === null ? undefined : patch.alpha;
  }
  if (patch.highlight !== undefined) {
    next.highlight = patch.highlight === null ? undefined : patch.highlight;
  }
  if (patch.outline !== undefined) {
    next.outline = patch.outline === null ? undefined : patch.outline;
  }
  return isLayerEmpty(next) ? undefined : next;
}

function mergeLayers(
  a?: StoredStyleLayer,
  b?: StoredStyleLayer,
  c?: StoredStyleLayer,
  d?: StoredStyleLayer
): ResolvedGpuStyle {
  return {
    show: d?.show ?? c?.show ?? b?.show ?? a?.show,
    color: d?.color ?? c?.color ?? b?.color ?? a?.color,
    colorMode: d?.colorMode ?? c?.colorMode ?? b?.colorMode ?? a?.colorMode,
    alpha: d?.alpha ?? c?.alpha ?? b?.alpha ?? a?.alpha,
    highlight: d?.highlight ?? c?.highlight ?? b?.highlight ?? a?.highlight,
    outline: d?.outline ?? c?.outline ?? b?.outline ?? a?.outline,
  };
}

function hasAnyResolvedOverride(s: ResolvedGpuStyle): boolean {
  return (
    s.show !== undefined ||
    s.color !== undefined ||
    s.alpha !== undefined ||
    s.highlight !== undefined ||
    s.outline !== undefined
  );
}

function pageBindingKey(isFine: boolean, geometry: number, pageIndex: number, set: number): string {
  return `${isFine ? 'f' : 'b'}:${geometry}:${pageIndex}:${set}`;
}

export interface StyleMutationOutcome {
  readonly occlusionDirty: boolean;
  readonly outlineDirty: boolean;
  readonly styleDirty: boolean;
}

/**
 * Coordinates 3-tier (model -> component -> feature/primitive) styling on unified Nanite tiles,
 * on-demand MZFT page fetching & GPU binding, streaming/LRU lifecycle sync, and click-through flags.
 */
export class NaniteStyleController {
  private readonly _tilesByModel = new Map<number, TileStyleRecord>();
  private _dynamicGlassCount = 0;

  constructor(
    private readonly _pool: NaniteFeatureStylePool,
    private readonly _pagePool: NanitePagePool,
    private readonly _scene: NaniteSceneTable,
    private readonly _resources: ResourceClient,
    private readonly _getNextFrameSerial: () => number,
    private readonly _onAsyncMutation: (outcome: StyleMutationOutcome) => void
  ) {}

  get stylePool(): NaniteFeatureStylePool {
    return this._pool;
  }

  /** Number of currently visible instances requiring glass OIT due to dynamic styling (alpha < 1 or mixed). */
  get dynamicGlassCount(): number {
    return this._dynamicGlassCount;
  }

  get hasActiveOutlines(): boolean {
    return this._pool.hasActiveOutlines;
  }

  hasModel(modelId: number): boolean {
    return this._tilesByModel.has(modelId);
  }

  registerTile(reg: StyleTileRegistration): void {
    const compByIndex = new Map<number, StyleComponentBinding>();
    const compsByGeom = new Map<number, number[]>();
    for (const c of reg.components) {
      compByIndex.set(c.component, c);
      let list = compsByGeom.get(c.geometry);
      if (list === undefined) {
        list = [];
        compsByGeom.set(c.geometry, list);
      }
      list.push(c.component);
    }
    this._tilesByModel.set(reg.modelId, {
      reg,
      compByIndex,
      compsByGeom,
      modelPatch: undefined,
      componentPatches: new Map(),
      featurePatches: new Map(),
      compGpu: new Map(),
      sharedMaps: new Map(),
      styledGeometries: new Map(),
      boundPages: new Map(),
      inflightPages: new Set(),
      abortController: new AbortController(),
      alive: true,
    });
  }

  unregisterTile(modelId: number): void {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined) {
      return;
    }
    tile.alive = false;
    tile.abortController.abort();
    this._tilesByModel.delete(modelId);

    for (const state of tile.compGpu.values()) {
      if (state.needsGlass) {
        this._dynamicGlassCount = Math.max(0, this._dynamicGlassCount - 1);
      }
      this._releaseComponentGpuResources(state);
    }
    tile.compGpu.clear();

    for (const shared of tile.sharedMaps.values()) {
      for (const entry of shared.entries.values()) {
        this._pool.releaseOutlineGroup(entry.outlineGroupId);
        this._pool.freeStyleRecord(entry.wordOffset);
      }
      this._pool.freeSpan(shared.wordOffset, shared.localCount);
    }
    tile.sharedMaps.clear();

    for (const bound of tile.boundPages.values()) {
      for (const span of bound.spans) {
        this._pool.freeSpan(span.word, span.length);
      }
    }
    tile.boundPages.clear();
    tile.inflightPages.clear();
  }

  /**
   * Apply a batch of style entries belonging to one registered MZTT model.
   * Resolves MZFT featureId/sourcePrimitive targets on demand and uploads resident page feature IDs.
   */
  async applyEntries(
    modelId: number,
    entries: readonly NormalizedModelFeatureStyleEntry[]
  ): Promise<StyleMutationOutcome> {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive) {
      return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
    }

    // 1. Collect MZFT queries for feature/primitive targets.
    const mzftQueries: { entryIndex: number; query: FeatureTargetQuery }[] = [];
    for (let i = 0; i < entries.length; i++) {
      const target = entries[i]!.target;
      if (target.kind === 'feature') {
        mzftQueries.push({ entryIndex: i, query: { kind: 'feature', featureId: target.featureId } });
      } else if (target.kind === 'primitive') {
        mzftQueries.push({
          entryIndex: i,
          query: {
            kind: 'primitive',
            sourcePrimitive: target.sourcePrimitive,
            ...(target.sourceMesh === undefined ? {} : { sourceMesh: target.sourceMesh }),
          },
        });
      }
    }

    const resolvedByEntry = new Map<
      number,
      readonly {
        set: number;
        setKind: 0 | 1;
        localId: number;
        localCount: number;
        constantComponents: readonly number[];
        constantGeometries: readonly number[];
        pagedGeometries: readonly number[];
      }[]
    >();

    if (mzftQueries.length > 0 && tile.reg.featureDescriptor !== undefined) {
      const desc = tile.reg.featureDescriptor;
      const op = this._resources.requestNativeStream({
        action: 'resolveFeatureTargets',
        ...desc,
        queries: mzftQueries.map((q) => q.query),
      });
      const reply = await op.promise;
      if (!tile.alive) {
        return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
      }
      if (reply.kind !== 'featureTargets') {
        throw new Error('Unexpected native stream reply for resolveFeatureTargets.');
      }
      for (let i = 0; i < mzftQueries.length; i++) {
        resolvedByEntry.set(mzftQueries[i]!.entryIndex, reply.results[i]?.matches ?? []);
      }
    }

    // 2. Mutate logical 3-tier patch tables.
    const dirtyComponents = new Set<number>();
    let touchAllComponents = false;

    for (let i = 0; i < entries.length; i++) {
      const { target, style } = entries[i]!;
      if (target.kind === 'model') {
        tile.modelPatch = applyPatchToLayer(tile.modelPatch, style);
        touchAllComponents = true;
        continue;
      }
      if (target.kind === 'component') {
        if (!tile.compByIndex.has(target.component)) {
          continue;
        }
        const next = applyPatchToLayer(tile.componentPatches.get(target.component), style);
        if (next === undefined) {
          tile.componentPatches.delete(target.component);
        } else {
          tile.componentPatches.set(target.component, next);
        }
        dirtyComponents.add(target.component);
        continue;
      }

      const matches = resolvedByEntry.get(i);
      if (matches === undefined || matches.length === 0) {
        // Fallback when tile has no MZFT descriptor but caller gave component hint.
        if (target.component !== undefined && tile.compByIndex.has(target.component)) {
          const next = applyPatchToLayer(tile.componentPatches.get(target.component), style);
          if (next === undefined) {
            tile.componentPatches.delete(target.component);
          } else {
            tile.componentPatches.set(target.component, next);
          }
          dirtyComponents.add(target.component);
        }
        continue;
      }

      const scopedComp =
        target.component !== undefined && tile.compByIndex.has(target.component) ? target.component : undefined;
      const scopedGeom =
        scopedComp !== undefined
          ? tile.compByIndex.get(scopedComp)!.geometry
          : target.geometry;

      for (const m of matches) {
        if (m.setKind === 1) {
          // Instance-level MZFT set maps directly to component patches!
          const comps = scopedComp !== undefined ? [scopedComp] : m.constantComponents;
          for (const comp of comps) {
            if (!tile.compByIndex.has(comp)) {
              continue;
            }
            const next = applyPatchToLayer(tile.componentPatches.get(comp), style);
            if (next === undefined) {
              tile.componentPatches.delete(comp);
            } else {
              tile.componentPatches.set(comp, next);
            }
            dirtyComponents.add(comp);
          }
          continue;
        }

        const key =
          scopedComp !== undefined
            ? `c:${scopedComp}:${m.set}:${m.localId}`
            : `t:${m.set}:${m.localId}`;
        const existing = tile.featurePatches.get(key);
        const nextLayer = applyPatchToLayer(existing?.patch, style);
        if (nextLayer === undefined) {
          tile.featurePatches.delete(key);
        } else {
          tile.featurePatches.set(key, {
            set: m.set,
            localCount: m.localCount,
            patch: nextLayer,
            constantComponents: m.constantComponents,
            constantGeometries: m.constantGeometries,
            pagedGeometries: m.pagedGeometries,
            scopedComponent: scopedComp,
            scopedGeometry: scopedGeom,
          });
        }

        if (scopedComp !== undefined) {
          dirtyComponents.add(scopedComp);
        } else {
          for (const g of m.constantGeometries) {
            for (const c of tile.compsByGeom.get(g) ?? []) {
              dirtyComponents.add(c);
            }
          }
          for (const g of m.pagedGeometries) {
            for (const c of tile.compsByGeom.get(g) ?? []) {
              dirtyComponents.add(c);
            }
          }
        }
      }
    }

    if (touchAllComponents) {
      for (const comp of tile.compByIndex.keys()) {
        dirtyComponents.add(comp);
      }
    }

    return this._commitTileChanges(tile, dirtyComponents);
  }

  /** Clear style overrides on specific targets or the entire model. */
  async clearModel(
    modelId: number,
    targets?: readonly NormalizedModelStyleTarget[]
  ): Promise<StyleMutationOutcome> {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive) {
      return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
    }
    if (targets !== undefined && targets.length > 0) {
      return this.applyEntries(
        modelId,
        targets.map((target) => ({ target, style: null }))
      );
    }
    if (
      tile.modelPatch === undefined &&
      tile.componentPatches.size === 0 &&
      tile.featurePatches.size === 0
    ) {
      return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
    }
    tile.modelPatch = undefined;
    tile.componentPatches.clear();
    tile.featurePatches.clear();
    const allComps = new Set<number>(tile.compByIndex.keys());
    return this._commitTileChanges(tile, allComps);
  }

  /** Sync component visibility and style state when a boot/fine instance swaps or tile show changes. */
  syncComponentInstance(modelId: number, component: number, handle: NaniteInstanceHandle): void {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive) {
      return;
    }
    const state = tile.compGpu.get(component);
    if (state === undefined) {
      this._scene.setInstanceVisible(handle, tile.reg.isVisible());
      return;
    }
    this._scene.setInstanceVisible(handle, tile.reg.isVisible() && state.effectiveVisible);
    this._scene.setInstanceStyleState(handle, {
      blend: state.lastBlend,
      alphaZero: state.lastAlphaZero,
      mixedTranslucent: state.lastMixed,
      hasInstanceStyle: state.lastHasInstStyle,
      instStyleWordOffset: state.instStyleWordOffset,
      hasFeatureStyle: state.lastHasFeatureStyle,
      featureMapWordOffset: state.lastMapWordOffset,
      hasOutline: state.lastHasOutline,
      hasOutlineXray: state.lastHasOutlineXray,
    });
  }

  /** Re-sync visibility of all components in a tile when model-level configure({ show }) toggles. */
  syncTileVisibility(modelId: number): void {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive) {
      return;
    }
    const tileVis = tile.reg.isVisible();
    for (const c of tile.reg.components) {
      const handle = c.getActiveInstance();
      if (handle === undefined) {
        continue;
      }
      const state = tile.compGpu.get(c.component);
      const effectiveVis = tileVis && (state === undefined ? true : state.effectiveVisible);
      this._scene.setInstanceVisible(handle, effectiveVis);
      if (state !== undefined) {
        const nextNeedsGlass = effectiveVis && (state.lastBlend || state.lastMixed);
        if (nextNeedsGlass !== state.needsGlass) {
          this._dynamicGlassCount += nextNeedsGlass ? 1 : -1;
          state.needsGlass = nextNeedsGlass;
        }
      }
    }
  }

  /** Called whenever a boot or fine detail page becomes resident in NanitePagePool. */
  onPageResident(
    modelId: number,
    isFine: boolean,
    geometry: number,
    pageIndex: number,
    clusterSlots: Uint32Array
  ): void {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || tile.reg.featureDescriptor === undefined) {
      return;
    }
    const sets = tile.styledGeometries.get(geometry);
    if (sets === undefined || sets.size === 0) {
      return;
    }
    const toFetch: { sel: FeaturePageSelector; isFine: boolean; clusterSlots: Uint32Array }[] = [];
    for (const set of sets) {
      const key = pageBindingKey(isFine, geometry, pageIndex, set);
      if (!tile.boundPages.has(key) && !tile.inflightPages.has(key)) {
        tile.inflightPages.add(key);
        toFetch.push({ sel: { geometry, page: pageIndex, set }, isFine, clusterSlots });
      }
    }
    if (toFetch.length > 0) {
      void this._fetchAndBindFeaturePages(tile, toFetch);
    }
  }

  /** Called whenever a resident fine page is evicted by LRU or retired so arena spans never leak. */
  onPageEvicted(modelId: number, isFine: boolean, geometry: number, pageIndex: number): void {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined) {
      return;
    }
    const prefix = `${isFine ? 'f' : 'b'}:${geometry}:${pageIndex}:`;
    for (const [key, bound] of tile.boundPages) {
      if (key.startsWith(prefix)) {
        for (const span of bound.spans) {
          this._pool.freeSpan(span.word, span.length);
        }
        tile.boundPages.delete(key);
      }
    }
  }

  private async _commitTileChanges(
    tile: TileStyleRecord,
    dirtyComponents: ReadonlySet<number>
  ): Promise<StyleMutationOutcome> {
    const frameSerial = this._getNextFrameSerial();
    let occlusionDirty = false;
    let outlineDirty = false;
    let styleDirty = false;

    // Rebuild styledGeometries index (which geometries require MZFT page IDs bound).
    tile.styledGeometries.clear();
    const addStyledGeom = (geom: number, set: number) => {
      let s = tile.styledGeometries.get(geom);
      if (s === undefined) {
        s = new Set();
        tile.styledGeometries.set(geom, s);
      }
      s.add(set);
    };

    const tileWideBySet = new Map<number, Map<number, FeaturePatchBucket>>();
    const compScopedByComp = new Map<number, Map<string, FeaturePatchBucket>>();

    for (const [key, bucket] of tile.featurePatches.entries()) {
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

    // Reconcile shared tile-level feature maps (used when a component has no own componentPatch or scoped features).
    for (const [set, shared] of Array.from(tile.sharedMaps.entries())) {
      if (!tileWideBySet.has(set)) {
        for (const entry of shared.entries.values()) {
          this._pool.releaseOutlineGroup(entry.outlineGroupId);
          this._pool.freeStyleRecord(entry.wordOffset);
        }
        this._pool.freeSpan(shared.wordOffset, shared.localCount);
        tile.sharedMaps.delete(set);
      }
    }
    for (const [set, localMap] of tileWideBySet) {
      const sample = localMap.values().next().value!;
      let shared = tile.sharedMaps.get(set);
      if (shared === undefined) {
        const wordOffset = this._pool.allocateFeatureMap(sample.localCount);
        shared = { wordOffset, localCount: sample.localCount, entries: new Map() };
        tile.sharedMaps.set(set, shared);
      }
      // Remove stale localIds from shared map.
      for (const [localId, entry] of Array.from(shared.entries.entries())) {
        if (!localMap.has(localId)) {
          this._pool.setFeatureMapEntry(shared.wordOffset, localId, 0);
          this._pool.releaseOutlineGroup(entry.outlineGroupId);
          this._pool.freeStyleRecord(entry.wordOffset);
          shared.entries.delete(localId);
        }
      }
      // Write / update active localIds (merged with modelPatch).
      for (const [localId, bucket] of localMap) {
        const merged = mergeLayers(tile.modelPatch, undefined, bucket.patch);
        let entry = shared.entries.get(localId);
        const prevOutline = entry?.outlineGroupId ?? 0;
        const nextOutline =
          merged.outline !== undefined && merged.show !== false
            ? this._pool.acquireOutlineGroup(merged.outline)
            : 0;
        if (prevOutline > 0) {
          this._pool.releaseOutlineGroup(prevOutline);
        }
        if (entry === undefined) {
          const recOff = this._pool.allocateStyleRecord();
          entry = { wordOffset: recOff, outlineGroupId: nextOutline };
          shared.entries.set(localId, entry);
          this._pool.setFeatureMapEntry(shared.wordOffset, localId, recOff);
        } else {
          entry.outlineGroupId = nextOutline;
        }
        this._pool.writeStyleRecord(entry.wordOffset, merged, nextOutline, frameSerial);
      }
    }

    // Reconcile each affected component's GPU instance state + optional own feature map.
    const tileVis = tile.reg.isVisible();
    for (const compIdx of dirtyComponents) {
      const binding = tile.compByIndex.get(compIdx);
      if (binding === undefined) {
        continue;
      }
      const compPatch = tile.componentPatches.get(compIdx);
      const scopedMap = compScopedByComp.get(compIdx);

      // Determine active feature set affecting this component (China Zun has 1 set: set=0).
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

      // Collect all feature overrides effective on this component.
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

      const instStyle = mergeLayers(tile.modelPatch, compPatch);
      const hasInstOverride = hasAnyResolvedOverride(instStyle);
      const hasFeatureOverride = effectiveFeatures.size > 0;

      let state = tile.compGpu.get(compIdx);
      if (!hasInstOverride && !hasFeatureOverride) {
        if (state !== undefined) {
          if (state.needsGlass) {
            this._dynamicGlassCount = Math.max(0, this._dynamicGlassCount - 1);
          }
          if (state.lastHasOutline || state.lastHasOutlineXray) {
            outlineDirty = true;
          }
          if (
            !state.effectiveVisible ||
            state.lastBlend !== binding.baseBlend ||
            state.lastAlphaZero !== !(binding.baseAlpha > 0) ||
            state.lastMixed ||
            state.lastHasFeatureStyle ||
            state.lastHasInstStyle
          ) {
            occlusionDirty = true;
          }
          styleDirty = true;
          this._releaseComponentGpuResources(state);
          tile.compGpu.delete(compIdx);
          const handle = binding.getActiveInstance();
          if (handle !== undefined) {
            this._scene.setInstanceVisible(handle, tileVis);
            this._scene.setInstanceStyleState(handle, {
              blend: binding.baseBlend,
              alphaZero: !(binding.baseAlpha > 0),
              mixedTranslucent: false,
              hasInstanceStyle: false,
              instStyleWordOffset: 0,
              hasFeatureStyle: false,
              featureMapWordOffset: 0,
              hasOutline: false,
              hasOutlineXray: false,
            });
          }
        }
        continue;
      }

      if (state === undefined) {
        state = {
          instStyleWordOffset: 0,
          instOutlineGroupId: 0,
          ownMapWordOffset: 0,
          ownMapLocalCount: 0,
          ownStyleEntries: new Map(),
          effectiveVisible: true,
          needsGlass: false,
          usesOwnMap: false,
          lastBlend: binding.baseBlend,
          lastAlphaZero: !(binding.baseAlpha > 0),
          lastMixed: false,
          lastHasInstStyle: false,
          lastHasFeatureStyle: false,
          lastMapWordOffset: 0,
          lastHasOutline: false,
          lastHasOutlineXray: false,
        };
        tile.compGpu.set(compIdx, state);
      }

      // 2a. Update instance-level StyleRecord.
      const prevInstOutline = state.instOutlineGroupId;
      const nextInstOutline =
        instStyle.outline !== undefined && instStyle.show !== false
          ? this._pool.acquireOutlineGroup(instStyle.outline)
          : 0;
      if (prevInstOutline > 0) {
        this._pool.releaseOutlineGroup(prevInstOutline);
      }
      state.instOutlineGroupId = nextInstOutline;

      if (hasInstOverride) {
        if (state.instStyleWordOffset === 0) {
          state.instStyleWordOffset = this._pool.allocateStyleRecord();
        }
        this._pool.writeStyleRecord(state.instStyleWordOffset, instStyle, nextInstOutline, frameSerial);
      } else if (state.instStyleWordOffset !== 0) {
        this._pool.freeStyleRecord(state.instStyleWordOffset);
        state.instStyleWordOffset = 0;
      }

      // 2b. Decide shared vs component-owned featureMap.
      const needsOwnMap =
        hasFeatureOverride &&
        (compPatch !== undefined || (scopedMap !== undefined && scopedMap.size > 0) || !tile.sharedMaps.has(activeSet!));

      let mapWordOffset = 0;
      if (hasFeatureOverride) {
        if (needsOwnMap) {
          if (state.ownMapWordOffset === 0 || state.ownMapLocalCount < activeLocalCount) {
            this._releaseOwnFeatureMap(state);
            state.ownMapWordOffset = this._pool.allocateFeatureMap(activeLocalCount);
            state.ownMapLocalCount = activeLocalCount;
          }
          for (const [localId, entry] of Array.from(state.ownStyleEntries.entries())) {
            if (!effectiveFeatures.has(localId)) {
              this._pool.setFeatureMapEntry(state.ownMapWordOffset, localId, 0);
              this._pool.releaseOutlineGroup(entry.outlineGroupId);
              this._pool.freeStyleRecord(entry.wordOffset);
              state.ownStyleEntries.delete(localId);
            }
          }
          for (const [localId, resolved] of effectiveFeatures) {
            let entry = state.ownStyleEntries.get(localId);
            const prevG = entry?.outlineGroupId ?? 0;
            const nextG =
              resolved.outline !== undefined && resolved.show !== false
                ? this._pool.acquireOutlineGroup(resolved.outline)
                : 0;
            if (prevG > 0) {
              this._pool.releaseOutlineGroup(prevG);
            }
            if (entry === undefined) {
              const off = this._pool.allocateStyleRecord();
              entry = { wordOffset: off, outlineGroupId: nextG };
              state.ownStyleEntries.set(localId, entry);
              this._pool.setFeatureMapEntry(state.ownMapWordOffset, localId, off);
            } else {
              entry.outlineGroupId = nextG;
            }
            this._pool.writeStyleRecord(entry.wordOffset, resolved, nextG, frameSerial);
          }
          mapWordOffset = state.ownMapWordOffset;
          state.usesOwnMap = true;
        } else {
          this._releaseOwnFeatureMap(state);
          mapWordOffset = tile.sharedMaps.get(activeSet!)!.wordOffset;
          state.usesOwnMap = false;
        }
      } else {
        this._releaseOwnFeatureMap(state);
        state.usesOwnMap = false;
      }

      // 2c. Derive instance-level routing flags (blend, alphaZero, mixedTranslucent, visibility, outline/X-Ray).
      const baseEffAlpha = instStyle.alpha ?? (binding.baseBlend ? binding.baseAlpha : 1.0);
      const instBlend = instStyle.alpha !== undefined ? baseEffAlpha > 0 && baseEffAlpha < 1 : binding.baseBlend;
      const instAlphaZero = baseEffAlpha <= 0;
      let anyFeatureVisible = false;
      let anyFeatureOpaque = false;
      let anyFeatureGlass = false;
      let anyFeatureHiddenOrZero = false;
      let anyOutline = nextInstOutline > 0;
      let anyOutlineXray = nextInstOutline > 0 && instStyle.outline?.xray === true;

      for (const resolved of effectiveFeatures.values()) {
        const fShow = resolved.show !== false;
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

      const effectiveVisible = instStyle.show !== false || anyFeatureVisible;
      const mixedTranslucent =
        hasFeatureOverride &&
        ((!instBlend && anyFeatureGlass) ||
          (instBlend && anyFeatureOpaque) ||
          (instAlphaZero && (anyFeatureOpaque || anyFeatureGlass)));

      const prevEffectiveVis = state.effectiveVisible;
      const prevNeedsGlass = state.needsGlass;
      const nextNeedsGlass = tileVis && effectiveVisible && (instBlend || mixedTranslucent);

      // Any feature-level show/alpha mutation or instance visibility/opacity boundary crossing invalidates HZB/Vis cache.
      if (
        prevEffectiveVis !== effectiveVisible ||
        state.lastBlend !== instBlend ||
        state.lastAlphaZero !== instAlphaZero ||
        state.lastMixed !== mixedTranslucent ||
        anyFeatureHiddenOrZero ||
        hasFeatureOverride !== state.lastHasFeatureStyle ||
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
      state.lastMapWordOffset = mapWordOffset;
      state.lastHasOutline = anyOutline;
      state.lastHasOutlineXray = anyOutlineXray;

      if (nextNeedsGlass !== prevNeedsGlass) {
        this._dynamicGlassCount += nextNeedsGlass ? 1 : -1;
        state.needsGlass = nextNeedsGlass;
      }

      const handle = binding.getActiveInstance();
      if (handle !== undefined) {
        this._scene.setInstanceVisible(handle, tileVis && effectiveVisible);
        this._scene.setInstanceStyleState(handle, {
          blend: instBlend,
          alphaZero: instAlphaZero,
          mixedTranslucent,
          hasInstanceStyle: hasInstOverride,
          instStyleWordOffset: state.instStyleWordOffset,
          hasFeatureStyle: hasFeatureOverride,
          featureMapWordOffset: mapWordOffset,
          hasOutline: anyOutline,
          hasOutlineXray: anyOutlineXray,
        });
      }
    }

    // 3. Release bound MZFT pages for geometries that no longer have any feature-level styles.
    for (const [key, bound] of Array.from(tile.boundPages.entries())) {
      const parts = key.split(':');
      const geom = Number(parts[1]);
      const set = Number(parts[3]);
      if (!tile.styledGeometries.get(geom)?.has(set)) {
        const clears = Array.from(bound.clusterSlots, (slot) => ({
          slot,
          featureMeta: 0,
          featureDataByteOffset: 0,
        }));
        this._pagePool.writeClusterFeatureBindings(clears);
        for (const span of bound.spans) {
          this._pool.freeSpan(span.word, span.length);
        }
        tile.boundPages.delete(key);
      }
    }

    // 4. Fetch & bind MZFT page data for all currently resident pages of styled geometries (await so caller sees immediate visual effect!).
    if (tile.reg.featureDescriptor !== undefined && tile.styledGeometries.size > 0) {
      const toFetch: { sel: FeaturePageSelector; isFine: boolean; clusterSlots: Uint32Array }[] = [];
      for (const [geom, sets] of tile.styledGeometries) {
        const residentPages = tile.reg.getResidentPagesForGeometry(geom);
        for (const page of residentPages) {
          for (const set of sets) {
            const key = pageBindingKey(page.isFine, geom, page.pageIndex, set);
            if (!tile.boundPages.has(key) && !tile.inflightPages.has(key)) {
              tile.inflightPages.add(key);
              toFetch.push({
                sel: { geometry: geom, page: page.pageIndex, set },
                isFine: page.isFine,
                clusterSlots: page.clusterSlots,
              });
            }
          }
        }
      }
      if (toFetch.length > 0) {
        const boundOutcome = await this._fetchAndBindFeaturePages(tile, toFetch, false);
        occlusionDirty ||= boundOutcome.occlusionDirty;
        outlineDirty ||= boundOutcome.outlineDirty;
        styleDirty ||= boundOutcome.styleDirty;
      }
    }

    return { occlusionDirty, outlineDirty, styleDirty };
  }

  private async _fetchAndBindFeaturePages(
    tile: TileStyleRecord,
    requests: readonly { sel: FeaturePageSelector; isFine: boolean; clusterSlots: Uint32Array }[],
    notifyAsync = true
  ): Promise<StyleMutationOutcome> {
    const desc = tile.reg.featureDescriptor;
    if (desc === undefined || requests.length === 0) {
      return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
    }
    let decodedPages: readonly DecodedFeaturePage[];
    const op = this._resources.requestNativeStream({
      action: 'readFeaturePages',
      ...desc,
      pages: requests.map((r) => r.sel),
    });
    const onAbort = () => op.cancel();
    tile.abortController.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const reply = await op.promise;
      if (reply.kind !== 'featurePages') {
        throw new Error('Unexpected native stream reply for readFeaturePages.');
      }
      decodedPages = reply.pages;
    } catch {
      for (const r of requests) {
        tile.inflightPages.delete(pageBindingKey(r.isFine, r.sel.geometry, r.sel.page, r.sel.set));
      }
      return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
    } finally {
      tile.abortController.signal.removeEventListener('abort', onAbort);
    }

    let boundAny = false;
    for (let i = 0; i < requests.length; i++) {
      const req = requests[i]!;
      const key = pageBindingKey(req.isFine, req.sel.geometry, req.sel.page, req.sel.set);
      tile.inflightPages.delete(key);
      if (!tile.alive || !tile.styledGeometries.get(req.sel.geometry)?.has(req.sel.set)) {
        continue;
      }
      // Verify the page is still resident with the exact same clusterSlots (not evicted while in flight).
      const stillResident = tile.reg
        .getResidentPagesForGeometry(req.sel.geometry)
        .some(
          (p) =>
            p.isFine === req.isFine &&
            p.pageIndex === req.sel.page &&
            p.clusterSlots === req.clusterSlots
        );
      if (!stillResident) {
        continue;
      }

      const decoded = decodedPages[i]!;
      const updates: { slot: number; featureMeta: number; featureDataByteOffset: number }[] = [];
      const spans: { word: number; length: number }[] = [];

      if (decoded.bytes !== undefined) {
        const clusterMap = this._pool.ingestDecodedMzftPage(
          decoded.bytes,
          decoded.version,
          decoded.localCount
        );
        for (let localCluster = 0; localCluster < req.clusterSlots.length; localCluster++) {
          const binding = clusterMap.get(localCluster);
          if (binding !== undefined) {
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

      if (updates.length > 0) {
        this._pagePool.writeClusterFeatureBindings(updates);
      }
      tile.boundPages.set(key, { clusterSlots: req.clusterSlots, spans });
      boundAny = true;
    }

    const outcome: StyleMutationOutcome = {
      occlusionDirty: boundAny,
      outlineDirty: boundAny && this._pool.hasActiveOutlines,
      styleDirty: boundAny,
    };
    if (notifyAsync && boundAny) {
      this._onAsyncMutation(outcome);
    }
    return outcome;
  }

  private _releaseOwnFeatureMap(state: ComponentGpuState): void {
    for (const entry of state.ownStyleEntries.values()) {
      this._pool.releaseOutlineGroup(entry.outlineGroupId);
      this._pool.freeStyleRecord(entry.wordOffset);
    }
    state.ownStyleEntries.clear();
    if (state.ownMapWordOffset !== 0) {
      this._pool.freeSpan(state.ownMapWordOffset, state.ownMapLocalCount);
      state.ownMapWordOffset = 0;
      state.ownMapLocalCount = 0;
    }
  }

  private _releaseComponentGpuResources(state: ComponentGpuState): void {
    this._releaseOwnFeatureMap(state);
    if (state.instOutlineGroupId > 0) {
      this._pool.releaseOutlineGroup(state.instOutlineGroupId);
      state.instOutlineGroupId = 0;
    }
    if (state.instStyleWordOffset !== 0) {
      this._pool.freeStyleRecord(state.instStyleWordOffset);
      state.instStyleWordOffset = 0;
    }
  }
}
