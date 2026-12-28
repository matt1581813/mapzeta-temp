import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { FeatureTargetQuery } from '../../../../shared/nanite/NativeStream.js';
import type { NormalizedFeatureBoundsPolicy } from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureStyleEntry,
  NormalizedModelStyleTarget,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import { NaniteDestructionMaskManager } from './NaniteDestructionMaskManager.js';
import { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import type { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import type {
  InstanceExplodeItemInput,
  NaniteInstanceExplodePass,
} from './NaniteInstanceExplodePass.js';
import type { NanitePagePool, ResidentPageHandle } from './NanitePagePool.js';
import type { NaniteInstanceHandle, NaniteSceneTable } from './NaniteSceneTable.js';
import { NaniteStyleCatalogFetcher } from './NaniteStyleCatalogFetcher.js';
import { commitTileChangesSync, type StyleCommitterHost } from './NaniteStyleCommitter.js';
import {
  EMPTY_STYLE_OUTCOME,
  applyPatchToLayer,
  hasTileManualTransforms,
  releaseComponentGpuResources,
  releaseExtraPlacementTransforms,
  releaseVirtualPlacementTransforms,
  type PreparedNaniteDestructionMask,
  type StyleComponentBinding,
  type StyleMutationOutcome,
  type StyleTileRegistration,
  type TileStyleRecord,
} from './NaniteStyleTypes.js';

export { estimateManualTransformRadius } from './NaniteStyleTypes.js';
export type {
  PreparedNaniteDestructionMask,
  StyleComponentBinding,
  StyleMutationOutcome,
  StyleResidentPageInfo,
  StyleTileRegistration,
} from './NaniteStyleTypes.js';

/**
 * Coordinates 3-tier (model -> component -> feature/primitive) styling on unified Nanite tiles,
 * on-demand MZFT page fetching & GPU binding, streaming/LRU lifecycle sync, and click-through flags.
 */
export class NaniteStyleController {
  private readonly _tilesByModel = new Map<number, TileStyleRecord>();
  private _dynamicGlassCount = 0;
  private _activeTransformTileCount = 0;
  private _explode: NormalizedModelExplodeOptions | undefined;
  private _customProgram:
    | {
        readonly enabled: boolean;
        readonly modelIds?: readonly number[] | undefined;
        readonly boundsPolicy: NormalizedFeatureBoundsPolicy;
      }
    | undefined;
  private _transformPass: NaniteFeatureTransformPass | undefined;
  private _instanceExplodePass: NaniteInstanceExplodePass | undefined;

  private readonly _catalogFetcher: NaniteStyleCatalogFetcher;
  private readonly _destructionMasks: NaniteDestructionMaskManager;
  private readonly _committerHost: StyleCommitterHost;

  constructor(
    private readonly _pool: NaniteFeatureStylePool,
    private readonly _pagePool: NanitePagePool,
    private readonly _scene: NaniteSceneTable,
    private readonly _resources: ResourceClient,
    private readonly _getNextFrameSerial: () => number,
    private readonly _onAsyncMutation: (outcome: StyleMutationOutcome) => void,
    private readonly _ensureTransformPass?: () => Promise<NaniteFeatureTransformPass>
  ) {
    this._catalogFetcher = new NaniteStyleCatalogFetcher({
      pool: _pool,
      pagePool: _pagePool,
      resources: _resources,
      tilesByModel: this._tilesByModel,
      getTransformPass: () => this._transformPass,
      doesGlobalTransformCoverModel: (modelId) => this._doesGlobalTransformCoverModel(modelId),
      onAsyncMutation: _onAsyncMutation,
    });
    this._committerHost = {
      pool: _pool,
      pagePool: _pagePool,
      scene: _scene,
      catalogFetcher: this._catalogFetcher,
      getNextFrameSerial: _getNextFrameSerial,
      getTransformPass: () => this._transformPass,
      doesCustomProgramCoverModel: (modelId) => this._doesCustomProgramCoverModel(modelId),
      doesExplodeCoverModel: (modelId) => this._doesExplodeCoverModel(modelId),
      adjustActiveTransformTileCount: (delta) => {
        this._activeTransformTileCount = Math.max(0, this._activeTransformTileCount + delta);
      },
      adjustDynamicGlassCount: (delta) => {
        this._dynamicGlassCount = Math.max(0, this._dynamicGlassCount + delta);
      },
    };
    this._destructionMasks = new NaniteDestructionMaskManager({
      tilesByModel: this._tilesByModel,
      resources: _resources,
      catalogFetcher: this._catalogFetcher,
      commitTileChangesSync: (tile, dirtyComponents) =>
        commitTileChangesSync(this._committerHost, tile, dirtyComponents),
    });
  }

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

  get hasActiveFeatureTransforms(): boolean {
    return this._activeTransformTileCount > 0;
  }

  /** Maximum manual per-feature translation expansion in meters across active tiles (excludes procedural explode). */
  get maxManualBoundExpandMeters(): number {
    if (this._activeTransformTileCount === 0) {
      return 0;
    }
    let maxManual = 0;
    for (const tile of this._tilesByModel.values()) {
      if (tile.transformActive && tile.maxManualTranslate > maxManual) {
        maxManual = tile.maxManualTranslate;
      }
    }
    let boundedCustom = 0;
    if (
      this._customProgram !== undefined &&
      this._customProgram.enabled &&
      this._customProgram.boundsPolicy.mode === 'bounded'
    ) {
      boundedCustom = this._customProgram.boundsPolicy.maxDisplacementMeters;
    }
    const base = Math.max(maxManual, boundedCustom);
    return base > 0 ? base + 6 : 0;
  }

  /** Conservative meters to inflate frustum bounds when per-feature explode or manual transforms are active. */
  get maxFeatureBoundExpandMeters(): number {
    if (this._activeTransformTileCount === 0) {
      return 0;
    }
    let explodeExpand = 0;
    if (this._explode !== undefined && this._explode.enabled && this._explode.progress > 0) {
      const modeMult =
        this._explode.mode === 'layered' ? 1.35 : this._explode.mode === 'spiral' ? 1.65 : 1.55;
      explodeExpand = this._explode.progress * Math.max(0, this._explode.radius) * modeMult;
    }
    let maxManual = 0;
    for (const tile of this._tilesByModel.values()) {
      if (tile.transformActive && tile.maxManualTranslate > maxManual) {
        maxManual = tile.maxManualTranslate;
      }
    }
    let boundedCustom = 0;
    if (
      this._customProgram !== undefined &&
      this._customProgram.enabled &&
      this._customProgram.boundsPolicy.mode === 'bounded'
    ) {
      boundedCustom = this._customProgram.boundsPolicy.maxDisplacementMeters;
    }
    const total = Math.max(explodeExpand + maxManual, boundedCustom + maxManual);
    return total > 0 ? total + 6 : 0;
  }

  prepareDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[]
  ): Promise<PreparedNaniteDestructionMask | undefined> {
    return this._destructionMasks.prepareDestructionMasks(modelId, targets);
  }

  applyPreparedDestructionMasks(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    return this._destructionMasks.applyPreparedDestructionMasks(prepared, masked);
  }

  applyDestructionMasksDirect(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    return this.applyPreparedDestructionMasks(prepared, masked);
  }

  setDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[],
    masked: boolean
  ): Promise<StyleMutationOutcome> {
    return this._destructionMasks.setDestructionMasks(modelId, targets, masked);
  }

  clearDestructionMasks(modelId: number): StyleMutationOutcome {
    return this._destructionMasks.clearDestructionMasks(modelId);
  }

  releasePreparedDestructionMasks(prepared: PreparedNaniteDestructionMask): void {
    this._destructionMasks.releasePreparedDestructionMasks(prepared);
  }

  hasModel(modelId: number): boolean {
    return this._tilesByModel.has(modelId);
  }

  /** Attach the GPU compute instance-explode pass (called lazily by NaniteDynamicControlCoordinator). */
  setInstanceExplodePass(pass: NaniteInstanceExplodePass | undefined): void {
    this._instanceExplodePass = pass;
  }

  /** Return true when any registered tile carries Instance-scope (`setKind === 1`) components for explode. */
  hasInstanceExplodeTiles(options: NormalizedModelExplodeOptions | undefined): boolean {
    if (options === undefined || !options.enabled || options.progress <= 0) {
      return false;
    }
    for (const tile of this._tilesByModel.values()) {
      if (
        tile.alive &&
        tile.instanceExplodeComponents !== undefined &&
        tile.instanceExplodeComponents.length > 0 &&
        this._doesExplodeCoverModel(tile.reg.modelId)
      ) {
        return true;
      }
    }
    return false;
  }

  /** Synchronize `NaniteInstanceExplodePass` tile GPU buffers with current explode coverage. */
  syncInstanceExplodePass(
    pass: NaniteInstanceExplodePass,
    options: NormalizedModelExplodeOptions | undefined
  ): boolean {
    this._instanceExplodePass = pass;
    const active = options !== undefined && options.enabled && options.progress > 0;
    if (!active) {
      return pass.clearAll(this._scene);
    }
    let changed = false;
    for (const tile of this._tilesByModel.values()) {
      if (!tile.alive) {
        continue;
      }
      const comps = tile.instanceExplodeComponents;
      const localIds = tile.instanceExplodeLocalIds;
      const wants =
        comps !== undefined && comps.length > 0 && this._doesExplodeCoverModel(tile.reg.modelId);
      if (!wants) {
        if (pass.removeTile(tile.reg.modelId, this._scene)) {
          changed = true;
        }
        continue;
      }
      if (!pass.hasTile(tile.reg.modelId)) {
        const items: InstanceExplodeItemInput[] = [];
        for (let i = 0; i < comps.length; i++) {
          const compIdx = comps[i]!;
          const comp = tile.compByIndex.get(compIdx);
          const handle = comp?.getActiveInstance();
          if (comp !== undefined && handle !== undefined) {
            items.push({
              handle,
              modelMatrix: comp.modelMatrix,
              featureLocalId: localIds !== undefined && i < localIds.length ? localIds[i]! : compIdx,
            });
          }
        }
        if (items.length > 0) {
          pass.ensureTile(tile.reg.modelId, items, this._scene);
          changed = true;
        }
      }
    }
    return changed;
  }

  /** Enable, update, or disable GPU explode effect across mounted Nanite tiles (O(1) fast path while animating). */
  async setExplodeEffect(options: NormalizedModelExplodeOptions | undefined): Promise<StyleMutationOutcome> {
    this._explode = options;
    const base = await this._reconcileGlobalTransformState();
    if (this._instanceExplodePass !== undefined) {
      const gpuChanged = this.syncInstanceExplodePass(this._instanceExplodePass, options);
      if (!gpuChanged && this._instanceExplodePass.activeTileCount === 0) {
        return base;
      }
      return {
        occlusionDirty: true,
        outlineDirty: base.outlineDirty,
        styleDirty: true,
      };
    }
    return base;
  }

  /** Enable, update, or clear a custom stateless FeatureTransformProgram across mounted Nanite tiles. */
  async setCustomProgramState(
    state:
      | {
          readonly enabled: boolean;
          readonly modelIds?: readonly number[] | undefined;
          readonly boundsPolicy: NormalizedFeatureBoundsPolicy;
        }
      | undefined
  ): Promise<StyleMutationOutcome> {
    this._customProgram = state;
    return this._reconcileGlobalTransformState();
  }

  /** Reconcile a newly mounted tile against an already-active global explode or custom transform program. */
  async reconcileTileExplode(modelId: number): Promise<StyleMutationOutcome> {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || !this._doesGlobalTransformCoverModel(modelId)) {
      return EMPTY_STYLE_OUTCOME;
    }
    const allComps = new Set<number>(tile.compByIndex.keys());
    const base = await this._commitTileChanges(tile, allComps);
    const instDirty =
      this._instanceExplodePass !== undefined &&
      this.syncInstanceExplodePass(this._instanceExplodePass, this._explode);
    if (!instDirty) {
      return base;
    }
    return {
      occlusionDirty: true,
      outlineDirty: base.outlineDirty,
      styleDirty: true,
    };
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
      destroyedComponents: new Set(),
      destroyedFeatures: new Map(),
      preparedMasks: new Set(),
      destructionBindings: new Map(),
      compGpu: new Map(),
      sharedMaps: new Map(),
      styledGeometries: new Map(),
      boundPages: new Map(),
      reducedPages: new Set(),
      inflightPages: new Map(),
      allCatalog: undefined,
      instanceExplodeComponents: undefined,
      instanceExplodeLocalIds: undefined,
      instanceExplodeApplied: false,
      precomputedBounds: undefined,
      precomputedBoundsNotified: false,
      transformActive: false,
      explodeActive: false,
      transformSet: 0,
      transformLocalCount: 0,
      transformBaseLocalCount: 0,
      transformTableWordOffset: 0,
      transformOnlyHeaderWordOffset: 0,
      extraPlacementTransforms: new Map(),
      virtualPlacementTransforms: new Map(),
      maxManualTranslate: 0,
      lastManualSignature: '',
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

    if (tile.transformActive) {
      tile.transformActive = false;
      tile.explodeActive = false;
      this._activeTransformTileCount = Math.max(0, this._activeTransformTileCount - 1);
      this._transformPass?.removeTile(modelId);
    }
    this._instanceExplodePass?.removeTile(modelId, this._scene);
    releaseExtraPlacementTransforms(this._pool, this._transformPass, tile);
    releaseVirtualPlacementTransforms(this._pool, tile);
    if (tile.transformTableWordOffset !== 0) {
      this._pool.freeTransformTable(tile.transformTableWordOffset, tile.transformLocalCount);
      tile.transformTableWordOffset = 0;
    }
    if (tile.transformOnlyHeaderWordOffset !== 0) {
      this._pool.freeFeatureHeader(tile.transformOnlyHeaderWordOffset);
      tile.transformOnlyHeaderWordOffset = 0;
    }

    for (const state of tile.compGpu.values()) {
      if (state.needsGlass) {
        this._dynamicGlassCount = Math.max(0, this._dynamicGlassCount - 1);
      }
      releaseComponentGpuResources(this._pool, state);
    }
    tile.compGpu.clear();

    for (const shared of tile.sharedMaps.values()) {
      for (const entry of shared.entries.values()) {
        this._pool.releaseOutlineGroup(entry.outlineGroupId);
        this._pool.freeStyleRecord(entry.wordOffset);
      }
      this._pool.freeFeatureHeader(shared.headerWordOffset);
      this._pool.freeSpan(shared.wordOffset, shared.localCount);
    }
    tile.sharedMaps.clear();

    for (const bound of tile.boundPages.values()) {
      for (const span of bound.spans) {
        this._pool.freeSpan(span.word, span.length);
      }
    }
    tile.boundPages.clear();
    tile.reducedPages.clear();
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
      return EMPTY_STYLE_OUTCOME;
    }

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
        return EMPTY_STYLE_OUTCOME;
      }
      if (reply.kind !== 'featureTargets') {
        throw new Error('Unexpected native stream reply for resolveFeatureTargets.');
      }
      for (let i = 0; i < mzftQueries.length; i++) {
        resolvedByEntry.set(mzftQueries[i]!.entryIndex, reply.results[i]?.matches ?? []);
      }
    }

    const dirtyComponents = new Set<number>();
    let touchAllComponents = false;

    for (let i = 0; i < entries.length; i++) {
      const { target, style } = entries[i]!;
      if (target.kind === 'model') {
        tile.modelPatch = applyPatchToLayer(tile.modelPatch, style);
        tile.reg.onModelStyleOverrideChanged?.(tile.modelPatch !== undefined);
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
        target.component !== undefined && tile.compByIndex.has(target.component)
          ? target.component
          : undefined;
      const scopedGeom =
        scopedComp !== undefined ? tile.compByIndex.get(scopedComp)!.geometry : target.geometry;

      for (const m of matches) {
        if (m.setKind === 1) {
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
          scopedComp !== undefined ? `c:${scopedComp}:${m.set}:${m.localId}` : `t:${m.set}:${m.localId}`;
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
      return EMPTY_STYLE_OUTCOME;
    }
    if (targets !== undefined && targets.length > 0) {
      return this.applyEntries(
        modelId,
        targets.map((target) => ({ target, style: null }))
      );
    }
    if (tile.modelPatch === undefined && tile.componentPatches.size === 0 && tile.featurePatches.size === 0) {
      return EMPTY_STYLE_OUTCOME;
    }
    tile.modelPatch = undefined;
    tile.reg.onModelStyleOverrideChanged?.(false);
    tile.componentPatches.clear();
    tile.featurePatches.clear();
    const allComps = new Set<number>(tile.compByIndex.keys());
    return this._commitTileChanges(tile, allComps);
  }

  /** Return a component's current effective style visibility (excluding HLOD cell suppression). */
  getComponentEffectiveVisible(modelId: number, component: number): boolean {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive) {
      return true;
    }
    const state = tile.compGpu.get(component);
    if (state !== undefined) {
      return state.effectiveVisible;
    }
    const comp = tile.compByIndex.get(component);
    return comp?.baseVisible !== false;
  }

  /** Sync component visibility and style state when a boot/fine instance swaps or tile show changes. */
  syncComponentInstance(modelId: number, component: number, handle: NaniteInstanceHandle): void {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive) {
      return;
    }
    const hlodVis = tile.reg.isComponentHlodVisible?.(component) ?? true;
    const state = tile.compGpu.get(component);
    if (state === undefined) {
      const comp = tile.compByIndex.get(component);
      const baseVis = comp?.baseVisible !== false;
      this._scene.setInstanceVisible(handle, tile.reg.isVisible() && baseVis && hlodVis);
      if (comp !== undefined) {
        this._scene.setInstanceStyleState(handle, {
          blend: comp.baseBlend,
          alphaZero: comp.baseAlpha <= 0,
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
      return;
    }
    this._scene.setInstanceVisible(handle, tile.reg.isVisible() && state.effectiveVisible && hlodVis);
    this._scene.setInstanceStyleState(handle, {
      blend: state.lastBlend,
      alphaZero: state.lastAlphaZero,
      mixedTranslucent: state.lastMixed,
      hasInstanceStyle: state.lastHasInstStyle,
      instStyleWordOffset: state.instStyleWordOffset,
      hasFeatureStyle: state.lastHasFeatureStyle,
      hasFeatureTransform: state.lastHasFeatureTransform,
      hasExplodeTransform: state.lastHasExplodeTransform,
      hasDynNodeBounds: state.lastHasDynNodeBounds,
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
      const baseVis = c.baseVisible !== false;
      const hlodVis = tile.reg.isComponentHlodVisible?.(c.component) ?? true;
      const effectiveVis = tileVis && hlodVis && (state === undefined ? baseVis : state.effectiveVisible);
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

  /** Return true if a geometry currently requires MZFT feature binding (explode/transform/feature styles). */
  needsFeatureBindingForGeometry(modelId: number, geometry: number): boolean {
    return this._catalogFetcher.needsFeatureBindingForGeometry(modelId, geometry);
  }

  bindPagesBeforePublish(
    modelId: number,
    pages: readonly {
      readonly isFine: boolean;
      readonly geometry: number;
      readonly pageIndex: number;
      readonly clusterSlots: Uint32Array;
      readonly handle?: ResidentPageHandle | undefined;
    }[]
  ): Promise<boolean> {
    return this._catalogFetcher.bindPagesBeforePublish(modelId, pages);
  }

  onPageResident(
    modelId: number,
    isFine: boolean,
    geometry: number,
    pageIndex: number,
    clusterSlots: Uint32Array,
    handle?: ResidentPageHandle
  ): void {
    this._catalogFetcher.onPageResident(modelId, isFine, geometry, pageIndex, clusterSlots, handle);
  }

  onPageEvicted(
    modelId: number,
    isFine: boolean,
    geometry: number,
    pageIndex: number,
    evictedHandle?: ResidentPageHandle
  ): void {
    this._catalogFetcher.onPageEvicted(modelId, isFine, geometry, pageIndex, evictedHandle);
  }

  private async _reconcileGlobalTransformState(): Promise<StyleMutationOutcome> {
    let occlusionDirty = false;
    let outlineDirty = false;
    let styleDirty = false;

    const tilesToCommit: TileStyleRecord[] = [];
    const tilesNeedingWarmup: TileStyleRecord[] = [];
    for (const tile of Array.from(this._tilesByModel.values())) {
      if (!tile.alive) {
        continue;
      }
      const wantsCustom = this._doesCustomProgramCoverModel(tile.reg.modelId);
      const wantsExplode = !wantsCustom && this._doesExplodeCoverModel(tile.reg.modelId);
      const hasManual = hasTileManualTransforms(tile);
      const nextActive =
        (wantsCustom || wantsExplode || hasManual) && tile.reg.featureDescriptor !== undefined;
      const nextExplodeActive = nextActive && wantsExplode;
      if (nextActive === tile.transformActive && nextExplodeActive === tile.explodeActive) {
        if (nextActive) {
          styleDirty = true;
        }
        continue;
      }
      tilesToCommit.push(tile);
      if (nextActive && !tile.transformActive) {
        tilesNeedingWarmup.push(tile);
      }
    }

    if (tilesToCommit.length === 0) {
      return { occlusionDirty, outlineDirty, styleDirty };
    }

    if (tilesNeedingWarmup.length > 0) {
      const warmupTasks: Promise<unknown>[] = [];
      if (this._transformPass === undefined && this._ensureTransformPass !== undefined) {
        warmupTasks.push(
          this._ensureTransformPass().then((pass) => {
            this._transformPass = pass;
          })
        );
      }
      for (const tile of tilesNeedingWarmup) {
        if (tile.allCatalog === undefined) {
          warmupTasks.push(this._catalogFetcher.ensureAllCatalog(tile));
        }
      }
      if (warmupTasks.length > 0) {
        await Promise.all(warmupTasks);
      }

      let neededTransformWords = 0;
      let totalResidentPages = 0;
      const prefetchTiles: TileStyleRecord[] = [];
      for (const tile of tilesNeedingWarmup) {
        if (!tile.alive || !this._doesGlobalTransformCoverModel(tile.reg.modelId)) {
          continue;
        }
        const cat = tile.allCatalog;
        if (cat === null || cat === undefined) {
          continue;
        }
        if (tile.transformTableWordOffset === 0) {
          let extraVirtualSlots = 0;
          const constIds = cat.constantGeometryLocalIds;
          if (constIds !== undefined && tile.precomputedBounds?.hasFeatureBounds) {
            for (const [geom, compIndices] of tile.compsByGeom) {
              if (compIndices.length > 1 && constIds.has(geom)) {
                extraVirtualSlots += compIndices.length - 1;
              }
            }
          }
          neededTransformWords +=
            4 + Math.max(1, cat.localCount + extraVirtualSlots) * 24 + 4 + extraVirtualSlots * 4;
        }
        totalResidentPages += cat.constantGeometries.length + cat.pagedGeometries.length * 2;
        prefetchTiles.push(tile);
      }
      if (neededTransformWords > 0) {
        const estimatedTotalWords =
          this._pool.capacityWords + neededTransformWords + totalResidentPages * 1024;
        try {
          this._pool.ensureCapacityWords(estimatedTotalWords);
        } catch {
          // Fall back to exact on-demand growth if headroom exceeds tight test/device budget.
        }
      }
      if (prefetchTiles.length > 0) {
        await Promise.all(prefetchTiles.map((tile) => this._catalogFetcher.prefetchExplodeFeaturePages(tile)));
      }
    }

    const outcomes = await Promise.all(
      tilesToCommit.map((tile) => {
        if (!tile.alive) {
          return Promise.resolve<StyleMutationOutcome>(EMPTY_STYLE_OUTCOME);
        }
        const allComps = new Set<number>(tile.compByIndex.keys());
        return this._commitTileChanges(tile, allComps);
      })
    );
    for (let i = 0; i < outcomes.length; i++) {
      const out = outcomes[i]!;
      occlusionDirty ||= out.occlusionDirty;
      outlineDirty ||= out.outlineDirty;
      styleDirty ||= out.styleDirty;
    }

    return { occlusionDirty, outlineDirty, styleDirty };
  }

  private async _commitTileChanges(
    tile: TileStyleRecord,
    dirtyComponents: ReadonlySet<number>
  ): Promise<StyleMutationOutcome> {
    const wantsCustom = this._doesCustomProgramCoverModel(tile.reg.modelId);
    const wantsExplode = !wantsCustom && this._doesExplodeCoverModel(tile.reg.modelId);
    const hasManual = hasTileManualTransforms(tile);
    const wantsTransform =
      (wantsCustom || wantsExplode || hasManual) && tile.reg.featureDescriptor !== undefined;

    if (wantsTransform && tile.allCatalog === undefined) {
      await this._catalogFetcher.ensureAllCatalog(tile);
      if (!tile.alive) {
        return EMPTY_STYLE_OUTCOME;
      }
    }
    if (
      wantsTransform &&
      tile.allCatalog !== null &&
      tile.allCatalog !== undefined &&
      this._transformPass === undefined
    ) {
      if (this._ensureTransformPass !== undefined) {
        this._transformPass = await this._ensureTransformPass();
        if (!tile.alive) {
          return EMPTY_STYLE_OUTCOME;
        }
      }
    }

    const outcome = commitTileChangesSync(this._committerHost, tile, dirtyComponents);
    return this._catalogFetcher.bindStyledResidentPages(tile, outcome);
  }

  private _doesExplodeCoverModel(modelId: number): boolean {
    if (this._explode === undefined || !this._explode.enabled) {
      return false;
    }
    return this._explode.modelIds === undefined || this._explode.modelIds.includes(modelId);
  }

  private _doesCustomProgramCoverModel(modelId: number): boolean {
    if (this._customProgram === undefined || !this._customProgram.enabled) {
      return false;
    }
    return this._customProgram.modelIds === undefined || this._customProgram.modelIds.includes(modelId);
  }

  private _doesGlobalTransformCoverModel(modelId: number): boolean {
    return this._doesCustomProgramCoverModel(modelId) || this._doesExplodeCoverModel(modelId);
  }
}
