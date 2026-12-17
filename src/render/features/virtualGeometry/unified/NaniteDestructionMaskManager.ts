import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { FeatureTargetQuery } from '../../../../shared/nanite/NativeStream.js';
import type { NormalizedModelStyleTarget } from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NaniteStyleCatalogFetcher } from './NaniteStyleCatalogFetcher.js';
import {
  EMPTY_STYLE_OUTCOME,
  pageBindingKey,
  type DestructionFeatureBucket,
  type PreparedNaniteDestructionMask,
  type StyleMutationOutcome,
  type StyleResidentPageInfo,
  type TileStyleRecord,
} from './NaniteStyleTypes.js';

export interface DestructionMaskManagerHost {
  readonly tilesByModel: ReadonlyMap<number, TileStyleRecord>;
  readonly resources: ResourceClient;
  readonly catalogFetcher: NaniteStyleCatalogFetcher;
  commitTileChangesSync(tile: TileStyleRecord, dirtyComponents: ReadonlySet<number>): StyleMutationOutcome;
}

/**
 * Transactional manager for Nanite destruction masks: resolves targets without hiding geometry,
 * reserves MZFT page bindings across rejected frames/retries, applies masks atomically, and releases bindings cleanly.
 */
export class NaniteDestructionMaskManager {
  constructor(private readonly _host: DestructionMaskManagerHost) {}

  async prepareDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[]
  ): Promise<PreparedNaniteDestructionMask | undefined> {
    const tile = this._host.tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || targets.length === 0) {
      return undefined;
    }

    const components = new Set<number>();
    const features = new Map<string, DestructionFeatureBucket>();
    const dirtyComponents = new Set<number>();
    const bindings = new Map<number, number>();
    const descriptor = tile.reg.featureDescriptor;

    const addComponent = (component: number): void => {
      if (tile.compByIndex.has(component)) {
        components.add(component);
        dirtyComponents.add(component);
      }
    };

    for (const target of targets) {
      if (target.modelId !== modelId) {
        return undefined;
      }

      if (target.kind === 'model') {
        for (const component of tile.compByIndex.keys()) {
          addComponent(component);
        }
        continue;
      }

      if (target.kind === 'component') {
        addComponent(target.component);
        continue;
      }

      if (descriptor === undefined) {
        return undefined;
      }

      const query: FeatureTargetQuery =
        target.kind === 'feature'
          ? { kind: 'feature', featureId: target.featureId }
          : {
              kind: 'primitive',
              sourcePrimitive: target.sourcePrimitive,
              ...(target.sourceMesh === undefined ? {} : { sourceMesh: target.sourceMesh }),
            };

      const operation = this._host.resources.requestNativeStream({
        action: 'resolveFeatureTargets',
        ...descriptor,
        queries: [query],
      });

      const abort = () => operation.cancel();
      tile.abortController.signal.addEventListener('abort', abort, { once: true });

      const reply = await operation.promise.finally(() => {
        tile.abortController.signal.removeEventListener('abort', abort);
      });

      if (!tile.alive || reply.kind !== 'featureTargets') {
        return undefined;
      }

      const matches = reply.results[0]?.matches;
      if (matches === undefined || matches.length === 0) {
        return undefined;
      }

      const scopedComponent = target.component;
      if (scopedComponent !== undefined && !tile.compByIndex.has(scopedComponent)) {
        return undefined;
      }

      const scopedGeometry =
        scopedComponent === undefined ? target.geometry : tile.compByIndex.get(scopedComponent)!.geometry;

      for (const match of matches) {
        if (match.setKind === 1) {
          if (scopedComponent !== undefined) {
            addComponent(scopedComponent);
          } else {
            for (const component of match.constantComponents) {
              addComponent(component);
            }
          }
          continue;
        }

        const key =
          scopedComponent === undefined
            ? `t:${match.set}:${match.localId}`
            : `c:${scopedComponent}:${match.set}:${match.localId}`;

        features.set(key, {
          set: match.set,
          localCount: match.localCount,
          constantComponents: match.constantComponents,
          constantGeometries: match.constantGeometries,
          pagedGeometries: match.pagedGeometries,
          scopedComponent,
          scopedGeometry,
        });

        const geometries =
          scopedGeometry === undefined
            ? [...match.constantGeometries, ...match.pagedGeometries]
            : [scopedGeometry];

        for (const geometry of geometries) {
          const existing = bindings.get(geometry);
          const styled = tile.styledGeometries.get(geometry);
          const reserved = tile.destructionBindings.get(geometry);

          if (
            (existing !== undefined && existing !== match.set) ||
            (styled !== undefined && !styled.has(match.set)) ||
            (reserved !== undefined && !reserved.has(match.set))
          ) {
            throw new Error(`Conflicting MZFT set for geometry ${geometry}.`);
          }

          bindings.set(geometry, match.set);

          if (scopedComponent !== undefined) {
            dirtyComponents.add(scopedComponent);
          } else {
            for (const component of tile.compsByGeom.get(geometry) ?? []) {
              dirtyComponents.add(component);
            }
          }
        }
      }
    }

    if (dirtyComponents.size === 0) {
      return undefined;
    }

    const prepared: PreparedNaniteDestructionMask = {
      modelId,
      registration: tile.reg,
      components,
      features,
      dirtyComponents,
      bindings,
    };

    tile.preparedMasks.add(prepared);
    for (const [geometry, set] of bindings) {
      tile.destructionBindings.set(geometry, new Set([set]));
    }

    try {
      const pages: StyleResidentPageInfo[] = [];
      for (const geometry of bindings.keys()) {
        for (const page of tile.reg.getResidentPagesForGeometry(geometry)) {
          pages.push(page);
        }
      }

      if (pages.length !== 0 && !(await this._host.catalogFetcher.bindPagesBeforePublish(modelId, pages))) {
        this.releasePreparedDestructionMasks(prepared);
        return undefined;
      }

      if (!tile.alive || !this._areDestructionPagesBound(tile, prepared)) {
        this.releasePreparedDestructionMasks(prepared);
        return undefined;
      }

      return prepared;
    } catch (error) {
      this.releasePreparedDestructionMasks(prepared);
      throw error;
    }
  }

  applyPreparedDestructionMasks(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    const tile = this._host.tilesByModel.get(prepared.modelId);
    if (tile === undefined || !tile.alive || tile.reg !== prepared.registration) {
      if (masked) {
        throw new Error('Destruction tile was retired before frame commit.');
      }
      return EMPTY_STYLE_OUTCOME;
    }

    if (masked && !this._areDestructionPagesBound(tile, prepared)) {
      throw new Error('Destruction feature bindings changed before frame commit.');
    }

    for (const component of prepared.components) {
      if (masked) {
        tile.destroyedComponents.add(component);
      } else {
        tile.destroyedComponents.delete(component);
      }
    }

    for (const [key, bucket] of prepared.features) {
      if (masked) {
        tile.destroyedFeatures.set(key, bucket);
      } else {
        tile.destroyedFeatures.delete(key);
      }
    }

    const outcome = this._host.commitTileChangesSync(tile, prepared.dirtyComponents);
    if (masked && !outcome.occlusionDirty && !outcome.outlineDirty && outcome.styleDirty) {
      return { ...outcome, glassOnlyDestruction: true };
    }
    return outcome;
  }

  async setDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[],
    masked: boolean
  ): Promise<StyleMutationOutcome> {
    const prepared = await this.prepareDestructionMasks(modelId, targets);
    if (prepared === undefined) {
      return EMPTY_STYLE_OUTCOME;
    }
    try {
      return this.applyPreparedDestructionMasks(prepared, masked);
    } finally {
      this.releasePreparedDestructionMasks(prepared);
    }
  }

  clearDestructionMasks(modelId: number): StyleMutationOutcome {
    const tile = this._host.tilesByModel.get(modelId);
    if (
      tile === undefined ||
      !tile.alive ||
      (tile.destroyedComponents.size === 0 && tile.destroyedFeatures.size === 0)
    ) {
      return EMPTY_STYLE_OUTCOME;
    }

    tile.destroyedComponents.clear();
    tile.destroyedFeatures.clear();

    return this._host.commitTileChangesSync(tile, new Set(tile.compByIndex.keys()));
  }

  releasePreparedDestructionMasks(prepared: PreparedNaniteDestructionMask): void {
    const tile = this._host.tilesByModel.get(prepared.modelId);
    if (tile === undefined || tile.reg !== prepared.registration || !tile.preparedMasks.delete(prepared)) {
      return;
    }

    for (const geometry of prepared.bindings.keys()) {
      let retained = false;
      for (const other of tile.preparedMasks) {
        if (other.bindings.has(geometry)) {
          retained = true;
          break;
        }
      }
      if (!retained) {
        tile.destructionBindings.delete(geometry);
      }
    }

    this._host.catalogFetcher.releaseUnusedFeatureBindings(tile);
  }

  private _areDestructionPagesBound(tile: TileStyleRecord, prepared: PreparedNaniteDestructionMask): boolean {
    for (const [geometry, set] of prepared.bindings) {
      const styled = tile.styledGeometries.get(geometry);
      if (styled !== undefined && !styled.has(set)) {
        return false;
      }

      for (const page of tile.reg.getResidentPagesForGeometry(geometry)) {
        const key = pageBindingKey(page.isFine, geometry, page.pageIndex, set);
        const bound = tile.boundPages.get(key);
        if (bound === undefined || bound.clusterSlots !== page.clusterSlots || bound.handle !== page.handle) {
          return false;
        }
      }
    }
    return true;
  }
}
