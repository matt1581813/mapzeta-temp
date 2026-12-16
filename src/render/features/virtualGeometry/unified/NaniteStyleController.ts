import type { Matrix4 } from '@cesium/core';
import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type {
  DecodedFeatureBounds,
  DecodedFeaturePage,
  FeatureDescriptor,
  FeaturePageSelector,
  FeatureTargetQuery,
} from '../../../../shared/nanite/NativeStream.js';
import {
  FEATURE_MATERIAL_OPAQUE,
  FEATURE_MATERIAL_TRANSLUCENT,
  type NormalizedFeatureBoundsPolicy,
} from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  ModelColorMode,
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureStyleEntry,
  NormalizedModelFeatureStylePatch,
  NormalizedModelFeatureTransform,
  NormalizedModelHighlightStyle,
  NormalizedModelOutlineStyle,
  NormalizedModelStyleTarget,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NanitePagePool, ResidentPageHandle } from './NanitePagePool.js';
import type { NaniteInstanceHandle, NaniteSceneTable } from './NaniteSceneTable.js';
import { NaniteFeatureStylePool, type ResolvedGpuStyle } from './NaniteFeatureStylePool.js';
import type { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';

export interface StyleComponentBinding {
  readonly component: number;
  readonly geometry: number;
  readonly modelMatrix: Matrix4;
  readonly baseBlend: boolean;
  readonly baseAlpha: number;
  getActiveInstance(): NaniteInstanceHandle | undefined;
  getLocalBoundRadius?(): number;
}

export interface StyleResidentPageInfo {
  readonly isFine: boolean;
  readonly geometry: number;
  readonly pageIndex: number;
  readonly clusterSlots: Uint32Array;
  readonly handle?: ResidentPageHandle | undefined;
}

export interface StyleTileRegistration {
  readonly modelId: number;
  readonly featureDescriptor: FeatureDescriptor | undefined;
  readonly components: readonly StyleComponentBinding[];
  isVisible(): boolean;
  getResidentPagesForGeometry(geometry: number): readonly StyleResidentPageInfo[];
  onPrecomputedBoundsReady?(bounds: DecodedFeatureBounds): void;
  onTransformActivationChanged?(active: boolean, bounds: DecodedFeatureBounds | undefined): void;
}

interface StoredStyleLayer {
  show?: boolean | undefined;
  color?: readonly [number, number, number] | undefined;
  colorMode?: ModelColorMode | undefined;
  alpha?: number | undefined;
  highlight?: NormalizedModelHighlightStyle | undefined;
  outline?: NormalizedModelOutlineStyle | undefined;
  transform?: NormalizedModelFeatureTransform | undefined;
}

interface BoundFeaturePage {
  readonly geometry: number;
  readonly set: number;
  readonly clusterSlots: Uint32Array;
  readonly handle: ResidentPageHandle | undefined;
  readonly spans: readonly { readonly word: number; readonly length: number }[];
}

interface InflightFeaturePage {
  readonly clusterSlots: Uint32Array;
  readonly handle: ResidentPageHandle | undefined;
  readonly promise: Promise<boolean>;
}

interface ComponentGpuState {
  instStyleWordOffset: number;
  instOutlineGroupId: number;
  ownMapWordOffset: number;
  ownHeaderWordOffset: number;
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
  lastHasFeatureTransform: boolean;
  lastHasExplodeTransform: boolean;
  lastHasDynNodeBounds: boolean;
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

interface TileAllFeatureCatalog {
  readonly set: number;
  readonly localCount: number;
  readonly constantComponents: readonly number[];
  readonly constantGeometries: readonly number[];
  readonly constantGeometryLocalIds?: ReadonlyMap<number, number> | undefined;
  readonly pagedGeometries: readonly number[];
}

interface ExtraPlacementTransformState {
  readonly key: string;
  readonly component: number;
  readonly geometry: number;
  transformTableWordOffset: number;
  transformOnlyHeaderWordOffset: number;
  lastManualSignature: string;
}

interface VirtualPlacementTransformState {
  readonly component: number;
  readonly geometry: number;
  readonly sourceLocalId: number;
  readonly virtualLocalId: number;
  headerWordOffset: number;
}

type DestructionFeatureBucket = Omit<FeaturePatchBucket, 'patch'>;

export interface PreparedNaniteDestructionMask {
  readonly modelId: number;
  readonly registration: StyleTileRegistration;
  readonly components: ReadonlySet<number>;
  readonly features: ReadonlyMap<string, DestructionFeatureBucket>;
  readonly dirtyComponents: ReadonlySet<number>;
  readonly bindings: ReadonlyMap<number, number>;
}

const EMPTY_DESTRUCTION_OUTCOME: StyleMutationOutcome = {
  occlusionDirty: false,
  outlineDirty: false,
  styleDirty: false,
};

interface TileStyleRecord {
  readonly reg: StyleTileRegistration;
  readonly compByIndex: Map<number, StyleComponentBinding>;
  readonly compsByGeom: Map<number, number[]>;
  modelPatch: StoredStyleLayer | undefined;
  readonly componentPatches: Map<number, StoredStyleLayer>;
  /** key = tile-wide `t:${set}:${localId}` or component-scoped `c:${comp}:${set}:${localId}`. */
  readonly featurePatches: Map<string, FeaturePatchBucket>;
  readonly destroyedComponents: Set<number>;
  readonly destroyedFeatures: Map<string, DestructionFeatureBucket>;
  readonly preparedMasks: Set<PreparedNaniteDestructionMask>;
  readonly destructionBindings: Map<number, Set<number>>;
  readonly compGpu: Map<number, ComponentGpuState>;
  /** Shared tile-level feature map per set (set -> map + 4-word TileFeatureHeader metadata). */
  readonly sharedMaps: Map<
    number,
    {
      wordOffset: number;
      headerWordOffset: number;
      localCount: number;
      entries: Map<number, { wordOffset: number; outlineGroupId: number }>;
    }
  >;
  readonly styledGeometries: Map<number, Set<number>>; // geometry -> active MZFT sets
  readonly boundPages: Map<string, BoundFeaturePage>; // `${isFine?'f':'b'}:${geom}:${page}:${set}`
  readonly reducedPages: Set<string>;
  readonly inflightPages: Map<string, InflightFeaturePage>;
  allCatalog: TileAllFeatureCatalog | null | undefined;
  precomputedBounds: DecodedFeatureBounds | null | undefined;
  precomputedBoundsNotified: boolean;
  transformActive: boolean;
  explodeActive: boolean;
  transformSet: number;
  transformLocalCount: number;
  transformBaseLocalCount: number;
  transformTableWordOffset: number;
  transformOnlyHeaderWordOffset: number;
  readonly extraPlacementTransforms: Map<number, ExtraPlacementTransformState>;
  readonly virtualPlacementTransforms: Map<number, VirtualPlacementTransformState>;
  maxManualTranslate: number;
  lastManualSignature: string;
  readonly abortController: AbortController;
  alive: boolean;
}

function matricesNearlyEqual(a: Matrix4, b: Matrix4): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 1e-6) {
      return false;
    }
  }
  return true;
}

function linear3x3NormUpperBound(
  r00: number,
  r01: number,
  r02: number,
  r10: number,
  r11: number,
  r12: number,
  r20: number,
  r21: number,
  r22: number
): number {
  const a00 = Math.abs(r00);
  const a01 = Math.abs(r01);
  const a02 = Math.abs(r02);
  const a10 = Math.abs(r10);
  const a11 = Math.abs(r11);
  const a12 = Math.abs(r12);
  const a20 = Math.abs(r20);
  const a21 = Math.abs(r21);
  const a22 = Math.abs(r22);
  const normInf = Math.max(a00 + a01 + a02, a10 + a11 + a12, a20 + a21 + a22);
  const norm1 = Math.max(a00 + a10 + a20, a01 + a11 + a21, a02 + a12 + a22);
  const frob = Math.hypot(r00, r01, r02, r10, r11, r12, r20, r21, r22);
  return Math.min(frob, Math.sqrt(norm1 * normInf));
}

function matrix4MaxLinearScale(m: Matrix4): number {
  return linear3x3NormUpperBound(
    m[0] ?? 1,
    m[4] ?? 0,
    m[8] ?? 0,
    m[1] ?? 0,
    m[5] ?? 1,
    m[9] ?? 0,
    m[2] ?? 0,
    m[6] ?? 0,
    m[10] ?? 1
  );
}

/**
 * Strictly conservative world-space maximum vertex displacement (in meters) induced by a manual
 * per-feature transform over all local vertices with ||p|| <= localBoundRadius.
 * Handles arbitrary 3D Euler rotations, non-uniform scaling/contraction, remote pivots, and instance scale.
 */
export function estimateManualTransformRadius(
  tr: NormalizedModelFeatureTransform,
  localBoundRadius = 0,
  maxInstanceScale = 1
): number {
  const safeInstScale = Number.isFinite(maxInstanceScale) && maxInstanceScale > 0 ? maxInstanceScale : 1;
  const effectiveLocalR = Number.isFinite(localBoundRadius) && localBoundRadius > 0 ? localBoundRadius : 20;
  if (tr.kind === 'trs') {
    const t = Math.hypot(tr.translation[0], tr.translation[1], tr.translation[2]);
    const cx = Math.cos(tr.rotation[0]);
    const sx = Math.sin(tr.rotation[0]);
    const cy = Math.cos(tr.rotation[1]);
    const sy = Math.sin(tr.rotation[1]);
    const cz = Math.cos(tr.rotation[2]);
    const sz = Math.sin(tr.rotation[2]);
    // Match WGSL eulerXyzMat3 = Rz * Ry * Rx followed by diag(scale).
    const r00 = cz * cy * tr.scale[0];
    const r01 = (cz * sy * sx - sz * cx) * tr.scale[1];
    const r02 = (cz * sy * cx + sz * sx) * tr.scale[2];
    const r10 = sz * cy * tr.scale[0];
    const r11 = (sz * sy * sx + cz * cx) * tr.scale[1];
    const r12 = (sz * sy * cx - cz * sx) * tr.scale[2];
    const r20 = -sy * tr.scale[0];
    const r21 = cy * sx * tr.scale[1];
    const r22 = cy * cx * tr.scale[2];
    const deltaNorm = linear3x3NormUpperBound(r00 - 1, r01, r02, r10, r11 - 1, r12, r20, r21, r22 - 1);
    const lever =
      tr.pivot !== undefined
        ? effectiveLocalR + Math.hypot(tr.pivot[0], tr.pivot[1], tr.pivot[2])
        : effectiveLocalR * 2;
    return (t + deltaNorm * lever) * safeInstScale;
  }
  const t = Math.hypot(tr.rows[3]!, tr.rows[7]!, tr.rows[11]!);
  const deltaNorm = linear3x3NormUpperBound(
    tr.rows[0]! - 1,
    tr.rows[1]!,
    tr.rows[2]!,
    tr.rows[4]!,
    tr.rows[5]! - 1,
    tr.rows[6]!,
    tr.rows[8]!,
    tr.rows[9]!,
    tr.rows[10]! - 1
  );
  return (t + deltaNorm * effectiveLocalR) * safeInstScale;
}

function manualTransformSignature(map: ReadonlyMap<number, NormalizedModelFeatureTransform>): string {
  if (map.size === 0) {
    return '';
  }
  const parts: string[] = [];
  for (const [id, tr] of map) {
    if (tr.kind === 'matrix') {
      parts.push(`${id}:m:${tr.rows.join(',')}`);
    } else {
      parts.push(
        `${id}:t:${tr.translation.join(',')}:${tr.rotation.join(',')}:${tr.scale.join(',')}:${tr.pivot?.join(',') ?? ''}`
      );
    }
  }
  return parts.join('|');
}

function isLayerEmpty(layer: StoredStyleLayer): boolean {
  return (
    layer.show === undefined &&
    layer.color === undefined &&
    layer.colorMode === undefined &&
    layer.alpha === undefined &&
    layer.highlight === undefined &&
    layer.outline === undefined &&
    layer.transform === undefined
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
  if (patch.transform !== undefined) {
    next.transform = patch.transform === null ? undefined : patch.transform;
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
    s.destroyed === true ||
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
  readonly reselectOnly?: boolean;
  /** True when a destruction mask only hid/updated pure translucent glass (never touches opaque HZB or static facade motion). */
  readonly glassOnlyDestruction?: boolean;
}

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

  constructor(
    private readonly _pool: NaniteFeatureStylePool,
    private readonly _pagePool: NanitePagePool,
    private readonly _scene: NaniteSceneTable,
    private readonly _resources: ResourceClient,
    private readonly _getNextFrameSerial: () => number,
    private readonly _onAsyncMutation: (outcome: StyleMutationOutcome) => void,
    private readonly _ensureTransformPass?: () => Promise<NaniteFeatureTransformPass>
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

  /**
   * Resolve destruction ownership without publishing visibility changes.
   * Binding reservations keep resident page metadata available across a
   * rejected frame and its subsequent retry.
   */
  async prepareDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[]
  ): Promise<PreparedNaniteDestructionMask | undefined> {
    const tile = this._tilesByModel.get(modelId);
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

      const operation = this._resources.requestNativeStream({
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

          // A cluster directory has one feature-binding slot. Publishing a
          // conflicting set would reinterpret the existing style or transform.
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

      if (pages.length !== 0 && !(await this.bindPagesBeforePublish(modelId, pages))) {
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

  applyPreparedDestructionMasks(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    const tile = this._tilesByModel.get(prepared.modelId);
    if (tile === undefined || !tile.alive || tile.reg !== prepared.registration) {
      if (masked) {
        throw new Error('Destruction tile was retired before frame commit.');
      }
      return EMPTY_DESTRUCTION_OUTCOME;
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

    const outcome = this._commitTileChangesSync(tile, prepared.dirtyComponents);
    if (masked && !outcome.occlusionDirty && !outcome.outlineDirty && outcome.styleDirty) {
      return { ...outcome, glassOnlyDestruction: true };
    }
    return outcome;
  }

  applyDestructionMasksDirect(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    return this.applyPreparedDestructionMasks(prepared, masked);
  }

  async setDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[],
    masked: boolean
  ): Promise<StyleMutationOutcome> {
    const prepared = await this.prepareDestructionMasks(modelId, targets);
    if (prepared === undefined) {
      return EMPTY_DESTRUCTION_OUTCOME;
    }

    try {
      return this.applyPreparedDestructionMasks(prepared, masked);
    } finally {
      this.releasePreparedDestructionMasks(prepared);
    }
  }

  clearDestructionMasks(modelId: number): StyleMutationOutcome {
    const tile = this._tilesByModel.get(modelId);
    if (
      tile === undefined ||
      !tile.alive ||
      (tile.destroyedComponents.size === 0 && tile.destroyedFeatures.size === 0)
    ) {
      return EMPTY_DESTRUCTION_OUTCOME;
    }

    tile.destroyedComponents.clear();
    tile.destroyedFeatures.clear();

    return this._commitTileChangesSync(tile, new Set(tile.compByIndex.keys()));
  }

  releasePreparedDestructionMasks(prepared: PreparedNaniteDestructionMask): void {
    const tile = this._tilesByModel.get(prepared.modelId);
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

    this._releaseUnusedFeatureBindings(tile);
  }

  hasModel(modelId: number): boolean {
    return this._tilesByModel.has(modelId);
  }

  /** Enable, update, or disable GPU explode effect across mounted Nanite tiles (O(1) fast path while animating). */
  async setExplodeEffect(options: NormalizedModelExplodeOptions | undefined): Promise<StyleMutationOutcome> {
    this._explode = options;
    return this._reconcileGlobalTransformState();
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

  private async _reconcileGlobalTransformState(): Promise<StyleMutationOutcome> {
    let occlusionDirty = false;
    let outlineDirty = false;
    let styleDirty = false;
    let reselectOnly = false;

    const tilesToCommit: TileStyleRecord[] = [];
    const tilesNeedingWarmup: TileStyleRecord[] = [];
    for (const tile of Array.from(this._tilesByModel.values())) {
      if (!tile.alive) {
        continue;
      }
      const wantsCustom = this._doesCustomProgramCoverModel(tile.reg.modelId);
      const wantsExplode = !wantsCustom && this._doesExplodeCoverModel(tile.reg.modelId);
      const hasManual = this._hasTileManualTransforms(tile);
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

    // Phase 1: Parallel warmup of transform compute pipelines + all tile MZFT catalogs so tiles never stall serially.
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
          warmupTasks.push(this._ensureAllCatalog(tile));
        }
      }
      if (warmupTasks.length > 0) {
        await Promise.all(warmupTasks);
      }

      // Phase 2: Pre-grow NaniteFeatureStylePool once (eliminating 6x cascading full-buffer reallocations/uploads)
      // and pre-fetch/bind all resident MZFT pages in parallel BEFORE toggling any instance transform flags.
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
        // Reserve transform tables + generous headroom for mode 1/2 MZFT spans in a single pool growth.
        const estimatedTotalWords =
          this._pool.capacityWords + neededTransformWords + totalResidentPages * 1024;
        try {
          this._pool.ensureCapacityWords(estimatedTotalWords);
        } catch {
          // If headroom estimate exceeds tight test/device budget, fall back to exact on-demand growth.
        }
      }
      if (prefetchTiles.length > 0) {
        await Promise.all(prefetchTiles.map((tile) => this._prefetchExplodeFeaturePages(tile)));
      }
    }

    // Phase 3: Commit all tiles in parallel so any residual page fetch overlaps instead of stalling serially.
    const outcomes = await Promise.all(
      tilesToCommit.map((tile) => {
        if (!tile.alive) {
          return Promise.resolve<StyleMutationOutcome>({
            occlusionDirty: false,
            outlineDirty: false,
            styleDirty: false,
          });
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

  /** Reconcile a newly mounted tile against an already-active global explode or custom transform program. */
  async reconcileTileExplode(modelId: number): Promise<StyleMutationOutcome> {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || !this._doesGlobalTransformCoverModel(modelId)) {
      return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
    }
    const allComps = new Set<number>(tile.compByIndex.keys());
    return this._commitTileChanges(tile, allComps);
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
    this._releaseExtraPlacementTransforms(tile);
    this._releaseVirtualPlacementTransforms(tile);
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
      this._releaseComponentGpuResources(state);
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
        target.component !== undefined && tile.compByIndex.has(target.component)
          ? target.component
          : undefined;
      const scopedGeom =
        scopedComp !== undefined ? tile.compByIndex.get(scopedComp)!.geometry : target.geometry;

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
      return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
    }
    if (targets !== undefined && targets.length > 0) {
      return this.applyEntries(
        modelId,
        targets.map((target) => ({ target, style: null }))
      );
    }
    if (tile.modelPatch === undefined && tile.componentPatches.size === 0 && tile.featurePatches.size === 0) {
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
      const comp = tile.compByIndex.get(component);
      this._scene.setInstanceVisible(handle, tile.reg.isVisible());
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
    this._scene.setInstanceVisible(handle, tile.reg.isVisible() && state.effectiveVisible);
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

  /** Return true if a geometry currently requires MZFT feature binding (explode/transform/feature styles). */
  needsFeatureBindingForGeometry(modelId: number, geometry: number): boolean {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || tile.reg.featureDescriptor === undefined) {
      return false;
    }
    const sets = tile.styledGeometries.get(geometry) ?? tile.destructionBindings.get(geometry);
    return sets !== undefined && sets.size > 0;
  }

  /**
   * Pre-bind MZFT feature metadata for newly transcoded (still pinned, not yet published) pages
   * so clusters never render unexploded/unstyled ghost frames before their featureMeta arrives.
   * Returns true only when all required sets bound cleanly for the exact live page handles.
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
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || tile.reg.featureDescriptor === undefined || pages.length === 0) {
      return true;
    }
    const toFetch: {
      sel: FeaturePageSelector;
      isFine: boolean;
      clusterSlots: Uint32Array;
      handle: ResidentPageHandle | undefined;
    }[] = [];
    const sharedPromises: Promise<boolean>[] = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i]!;
      if (p.handle !== undefined && !this._pagePool.isPageAlive(p.handle)) {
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

  /** Called whenever a boot or fine detail page becomes resident in NanitePagePool. */
  onPageResident(
    modelId: number,
    isFine: boolean,
    geometry: number,
    pageIndex: number,
    clusterSlots: Uint32Array,
    handle?: ResidentPageHandle
  ): void {
    const tile = this._tilesByModel.get(modelId);
    if (tile === undefined || !tile.alive || tile.reg.featureDescriptor === undefined) {
      return;
    }
    if (handle !== undefined && !this._pagePool.isPageAlive(handle)) {
      return;
    }
    const sets = tile.styledGeometries.get(geometry) ?? tile.destructionBindings.get(geometry);
    if (sets === undefined || sets.size === 0) {
      return;
    }
    const toFetch: {
      sel: FeaturePageSelector;
      isFine: boolean;
      clusterSlots: Uint32Array;
      handle: ResidentPageHandle | undefined;
    }[] = [];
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

  /** Called whenever a resident fine page is evicted by LRU or retired so arena spans never leak. */
  onPageEvicted(
    modelId: number,
    isFine: boolean,
    geometry: number,
    pageIndex: number,
    evictedHandle?: ResidentPageHandle
  ): void {
    const tile = this._tilesByModel.get(modelId);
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
        this._pool.freeSpan(span.word, span.length);
      }
      tile.boundPages.delete(key);
      tile.reducedPages.delete(key);
    }
  }

  private async _commitTileChanges(
    tile: TileStyleRecord,
    dirtyComponents: ReadonlySet<number>
  ): Promise<StyleMutationOutcome> {
    // 0. Reconcile per-feature GPU transform table (custom program, explode, and explicit per-feature manual overrides).
    const wantsCustom = this._doesCustomProgramCoverModel(tile.reg.modelId);
    const wantsExplode = !wantsCustom && this._doesExplodeCoverModel(tile.reg.modelId);
    const hasManual = this._hasTileManualTransforms(tile);
    const wantsTransform =
      (wantsCustom || wantsExplode || hasManual) && tile.reg.featureDescriptor !== undefined;

    if (wantsTransform && tile.allCatalog === undefined) {
      await this._ensureAllCatalog(tile);
      if (!tile.alive) {
        return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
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
          return { occlusionDirty: false, outlineDirty: false, styleDirty: false };
        }
      }
    }

    const outcome = this._commitTileChangesSync(tile, dirtyComponents);
    return this._bindStyledResidentPages(tile, outcome);
  }

  /**
   * Publish already-prepared style state. Destruction transactions enter here
   * directly, before the Scene and style pools flush into the frame encoder.
   */
  private _commitTileChangesSync(
    tile: TileStyleRecord,
    dirtyComponents: ReadonlySet<number>
  ): StyleMutationOutcome {
    const frameSerial = this._getNextFrameSerial();
    let occlusionDirty = false;
    let outlineDirty = false;
    let styleDirty = false;
    let reselectOnly = false;
    const effectiveDirty = new Set<number>(dirtyComponents);

    // Re-evaluate live custom/explode/manual demand after awaits so a concurrent disable/clear is never overwritten.
    const liveWantsCustom = this._doesCustomProgramCoverModel(tile.reg.modelId);
    const liveWantsExplode = !liveWantsCustom && this._doesExplodeCoverModel(tile.reg.modelId);
    const liveHasManual = this._hasTileManualTransforms(tile);
    const liveWantsTransform =
      (liveWantsCustom || liveWantsExplode || liveHasManual) && tile.reg.featureDescriptor !== undefined;
    const nextTransformActive =
      liveWantsTransform &&
      tile.allCatalog !== null &&
      tile.allCatalog !== undefined &&
      this._transformPass !== undefined;

    if (nextTransformActive) {
      const cat = tile.allCatalog!;
      const manualOverrides = this._collectManualTransforms(tile, cat.set, cat.localCount);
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

      // Identify components requiring independent transform slots:
      // - Constant-feature multi-placement shared instances with precomputed bounds pack into compact virtual slots
      //   appended to the tile's single transform table (0 extra GPUBuffers, 24 words/placement instead of full table).
      // - Multi-feature shared instances or component-scoped overrides without virtual slots fall back to extra tables.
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
              if (
                binding !== undefined &&
                !matricesNearlyEqual(repBinding.modelMatrix, binding.modelMatrix)
              ) {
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

      const neededExtraComps = new Set<number>();
      for (const compIndices of tile.compsByGeom.values()) {
        if (compIndices.length <= 1) {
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
        const compManual = this._collectManualTransforms(tile, cat.set, cat.localCount, compIdx);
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
          allocatedTable = this._pool.allocateTransformTable(totalTransformSlots);
          allocatedHeader = this._pool.allocateFeatureHeader(cat.localCount);
          tableWord = allocatedTable;
          headerWord = allocatedHeader;
          this._pool.updateFeatureHeader(headerWord, 0, tableWord, 0, cat.localCount);
          for (let v = 0; v < plannedVirtuals.length; v++) {
            const pv = plannedVirtuals[v]!;
            const vh = this._pool.allocateFeatureHeader(cat.localCount);
            const redirectFlag = (0x80000000 | (pv.virtualLocalId & 0x7fffffff)) >>> 0;
            this._pool.updateFeatureHeader(vh, 0, tableWord, redirectFlag, cat.localCount);
            newlyCreatedVirtuals.push({
              component: pv.component,
              geometry: pv.geometry,
              sourceLocalId: pv.sourceLocalId,
              virtualLocalId: pv.virtualLocalId,
              headerWordOffset: vh,
            });
          }
        }
        this._transformPass!.ensureTile({
          modelId: tile.reg.modelId,
          localCount: totalTransformSlots,
          headerWordOffset: headerWord,
          transformTableWordOffset: tableWord,
          components: tile.reg.components.map((c) => ({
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
          this._transformPass!.setPrecomputedFeatureBounds(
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

        // Propagate tile-wide and component-scoped manual transforms onto virtual placement slots.
        if (tile.virtualPlacementTransforms.size > 0) {
          const hasAnyManual =
            manualOverrides.size > 0 || tile.componentPatches.size > 0 || tile.featurePatches.size > 0;
          if (hasAnyManual) {
            for (const vp of tile.virtualPlacementTransforms.values()) {
              const vpManual = this._collectManualTransforms(tile, cat.set, cat.localCount, vp.component);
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
            const exTable = this._pool.allocateTransformTable(cat.localCount);
            let exHeader = 0;
            try {
              exHeader = this._pool.allocateFeatureHeader(cat.localCount);
            } catch (err) {
              this._pool.freeTransformTable(exTable, cat.localCount);
              throw err;
            }
            this._pool.updateFeatureHeader(exHeader, 0, exTable, 0, cat.localCount);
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
          this._transformPass!.ensureTile({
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
            this._transformPass!.setPrecomputedFeatureBounds(
              ex.key,
              preBounds.featureBoundsWords,
              ex.component
            );
          } else {
            // Seed any already-bound pages for this geometry into the new dedicated placement pass.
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
                this._transformPass!.enqueueBoundClusters(ex.key, exBatch);
              }
            }
          }
        }
        // Release obsolete extra placement tables whose component-scoped transforms were cleared.
        for (const [compIdx, extra] of Array.from(tile.extraPlacementTransforms.entries())) {
          if (!neededExtraComps.has(compIdx)) {
            this._transformPass?.removeTile(extra.key);
            if (extra.transformOnlyHeaderWordOffset !== 0) {
              this._pool.freeFeatureHeader(extra.transformOnlyHeaderWordOffset);
            }
            if (extra.transformTableWordOffset !== 0 && cat.localCount > 0) {
              this._pool.freeTransformTable(extra.transformTableWordOffset, cat.localCount);
            }
            tile.extraPlacementTransforms.delete(compIdx);
            effectiveDirty.add(compIdx);
            occlusionDirty = true;
          }
        }

        const sig = manualTransformSignature(manualOverrides);
        if (!wasActive || sig !== tile.lastManualSignature) {
          this._transformPass!.setManualOverrides(tile.reg.modelId, manualOverrides);
          tile.lastManualSignature = sig;
          occlusionDirty = true;
        }
        for (const [compIdx, extra] of tile.extraPlacementTransforms) {
          const compManual = extraManualMaps.get(compIdx) ?? manualOverrides;
          const compSig = manualTransformSignature(compManual);
          const isNew = newlyCreatedExtras.includes(extra);
          if (!wasActive || isNew || compSig !== extra.lastManualSignature) {
            this._transformPass!.setManualOverrides(extra.key, compManual);
            extra.lastManualSignature = compSig;
            occlusionDirty = true;
          }
        }
      } catch (error) {
        for (const vp of newlyCreatedVirtuals) {
          tile.virtualPlacementTransforms.delete(vp.component);
          this._pool.freeFeatureHeader(vp.headerWordOffset);
        }
        for (const ex of newlyCreatedExtras) {
          tile.extraPlacementTransforms.delete(ex.component);
          this._transformPass?.removeTile(ex.key);
          this._pool.freeFeatureHeader(ex.transformOnlyHeaderWordOffset);
          this._pool.freeTransformTable(ex.transformTableWordOffset, cat.localCount);
        }
        if (!wasActive) {
          this._transformPass?.removeTile(tile.reg.modelId);
        }
        if (allocatedHeader !== 0) {
          this._pool.freeFeatureHeader(allocatedHeader);
        }
        if (allocatedTable !== 0) {
          this._pool.freeTransformTable(allocatedTable, totalTransformSlots);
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
          this._activeTransformTileCount++;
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
      this._activeTransformTileCount = Math.max(0, this._activeTransformTileCount - 1);
      tile.reg.onTransformActivationChanged?.(false, undefined);
      this._transformPass?.removeTile(tile.reg.modelId);
      this._releaseExtraPlacementTransforms(tile);
      this._releaseVirtualPlacementTransforms(tile);
      if (tile.transformTableWordOffset !== 0) {
        this._pool.freeTransformTable(tile.transformTableWordOffset, tile.transformLocalCount);
        tile.transformTableWordOffset = 0;
      }
      if (tile.transformOnlyHeaderWordOffset !== 0) {
        this._pool.freeFeatureHeader(tile.transformOnlyHeaderWordOffset);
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

    // Rebuild styledGeometries index (each cluster carries one 64-bit feature binding slot in clusterDirectory,
    // so each geometry deterministically binds to at most one primary MZFT set: transformSet first, else first styled set).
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

    // Reconcile shared tile-level feature maps (used when a component has no own componentPatch or scoped features).
    for (const [set, shared] of Array.from(tile.sharedMaps.entries())) {
      if (!tileWideBySet.has(set)) {
        for (const entry of shared.entries.values()) {
          this._pool.releaseOutlineGroup(entry.outlineGroupId);
          this._pool.freeStyleRecord(entry.wordOffset);
        }
        this._pool.freeFeatureHeader(shared.headerWordOffset);
        this._pool.freeSpan(shared.wordOffset, shared.localCount);
        tile.sharedMaps.delete(set);
      }
    }
    for (const [set, localMap] of tileWideBySet) {
      const sample = localMap.values().next().value!;
      let shared = tile.sharedMaps.get(set);
      if (shared === undefined) {
        const wordOffset = this._pool.allocateFeatureMap(sample.localCount);
        const headerWordOffset = this._pool.allocateFeatureHeader(sample.localCount);
        shared = { wordOffset, headerWordOffset, localCount: sample.localCount, entries: new Map() };
        tile.sharedMaps.set(set, shared);
      }
      this._pool.updateFeatureHeader(
        shared.headerWordOffset,
        shared.wordOffset,
        tile.transformTableWordOffset,
        0,
        shared.localCount
      );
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
        const merged: ResolvedGpuStyle = {
          ...mergeLayers(tile.modelPatch, undefined, bucket.patch),
          destroyed: tile.destroyedFeatures.has(`t:${set}:${localId}`),
        };
        let entry = shared.entries.get(localId);
        const prevOutline = entry?.outlineGroupId ?? 0;
        const nextOutline =
          merged.outline !== undefined && merged.show !== false && !merged.destroyed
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
    const hasTileTransform = tile.transformActive && tile.transformTableWordOffset !== 0;
    for (const compIdx of effectiveDirty) {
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

      // Collect all visual feature overrides effective on this component.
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
      if (!hasInstOverride && !hasFeatureOverride && !hasTileTransform) {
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
            state.lastHasFeatureTransform ||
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

      if (state === undefined) {
        state = {
          instStyleWordOffset: 0,
          instOutlineGroupId: 0,
          ownMapWordOffset: 0,
          ownHeaderWordOffset: 0,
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
          lastHasFeatureTransform: false,
          lastHasExplodeTransform: false,
          lastHasDynNodeBounds: false,
          lastMapWordOffset: 0,
          lastHasOutline: false,
          lastHasOutlineXray: false,
        };
        tile.compGpu.set(compIdx, state);
      }

      // 2a. Update instance-level StyleRecord.
      const prevInstOutline = state.instOutlineGroupId;
      const nextInstOutline =
        instStyle.outline !== undefined && instStyle.show !== false && !instStyle.destroyed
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

      // 2b. Decide shared vs component-owned featureMap & resolve 4-word TileFeatureHeader offset.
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
            this._releaseOwnFeatureMap(state);
            state.ownMapWordOffset = this._pool.allocateFeatureMap(activeLocalCount);
            state.ownHeaderWordOffset = this._pool.allocateFeatureHeader(activeLocalCount);
            state.ownMapLocalCount = activeLocalCount;
          }
          this._pool.updateFeatureHeader(
            state.ownHeaderWordOffset,
            state.ownMapWordOffset,
            compTransformTableWord,
            compTransformFlags,
            state.ownMapLocalCount
          );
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
              resolved.outline !== undefined && resolved.show !== false && !resolved.destroyed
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
          headerWordOffset = state.ownHeaderWordOffset;
          state.usesOwnMap = true;
        } else {
          this._releaseOwnFeatureMap(state);
          const shared = tile.sharedMaps.get(activeSet!)!;
          if (virtualPlacement !== undefined) {
            this._pool.updateFeatureHeader(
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
        this._releaseOwnFeatureMap(state);
        state.usesOwnMap = false;
        if (hasTileTransform) {
          if (virtualPlacement !== undefined) {
            this._pool.updateFeatureHeader(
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

      // 2c. Derive instance-level routing flags (blend, alphaZero, mixedTranslucent, visibility, outline/X-Ray).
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

      const effectiveVisible = !componentDestroyed && (instStyle.show !== false || anyFeatureVisible);
      const mixedTranslucent =
        hasFeatureOverride &&
        ((!instBlend && anyFeatureGlass) ||
          (instBlend && anyFeatureOpaque) ||
          (instAlphaZero && (anyFeatureOpaque || anyFeatureGlass)));

      const prevEffectiveVis = state.effectiveVisible;
      const prevNeedsGlass = state.needsGlass;
      const nextNeedsGlass = tileVis && effectiveVisible && (instBlend || mixedTranslucent);

      const hasTileExplode = hasTileTransform && liveWantsExplode;
      const hasTileDynNodeBounds =
        hasTileTransform && extraPlacement === undefined && tile.precomputedBounds?.hasNodeRefit === true;
      // Pure translucent glass components never write to opaqueDepth or the opaque HZB pyramid,
      // so masking individual torn glass panes does not invalidate opaque cluster occlusion.
      const isPureGlassOnlyChange =
        binding.baseBlend &&
        instBlend &&
        state.lastBlend &&
        !mixedTranslucent &&
        !state.lastMixed &&
        state.lastAlphaZero === instAlphaZero &&
        !hasTileTransform &&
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
        hasTileTransform !== state.lastHasFeatureTransform ||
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
      state.lastHasFeatureTransform = hasTileTransform;
      state.lastHasExplodeTransform = hasTileExplode;
      state.lastHasDynNodeBounds = hasTileDynNodeBounds;
      state.lastMapWordOffset = headerWordOffset;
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
          hasFeatureTransform: hasTileTransform,
          hasExplodeTransform: hasTileExplode,
          hasDynNodeBounds: hasTileDynNodeBounds,
          featureMapWordOffset: headerWordOffset,
          hasOutline: anyOutline,
          hasOutlineXray: anyOutlineXray,
        });
      }
    }

    // 3. Release bound MZFT pages for geometries that no longer have any feature-level styles, transforms, or destruction reservations.
    this._releaseUnusedFeatureBindings(tile);

    // 3b. Enqueue any already-bound MZFT pages that haven't been reduced into featureBounds yet.
    if (tile.transformActive && this._transformPass !== undefined) {
      for (const [key, bound] of tile.boundPages) {
        if (bound.set === tile.transformSet && !tile.reducedPages.has(key)) {
          if (bound.handle === undefined || this._pagePool.isPageAlive(bound.handle)) {
            this._enqueuePageForReduce(tile, key, bound.geometry, bound.clusterSlots, bound.handle);
          }
        }
      }
    }

    return { occlusionDirty, outlineDirty, styleDirty, ...(reselectOnly ? { reselectOnly: true } : {}) };
  }

  private _releaseUnusedFeatureBindings(tile: TileStyleRecord): void {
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

      this._pagePool.writeClusterFeatureBindings(clears, bound.handle);

      for (const span of bound.spans) {
        this._pool.freeSpan(span.word, span.length);
      }

      tile.boundPages.delete(key);
      tile.reducedPages.delete(key);
    }
  }

  private async _bindStyledResidentPages(
    tile: TileStyleRecord,
    outcome: StyleMutationOutcome
  ): Promise<StyleMutationOutcome> {
    let { occlusionDirty, outlineDirty, styleDirty } = outcome;

    // 4. Fetch & bind MZFT page data for all currently resident pages of styled geometries (await so caller sees immediate visual effect!).
    if (tile.reg.featureDescriptor !== undefined && tile.styledGeometries.size > 0) {
      const toFetch: {
        sel: FeaturePageSelector;
        isFine: boolean;
        clusterSlots: Uint32Array;
        handle: ResidentPageHandle | undefined;
      }[] = [];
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

  private async _prefetchExplodeFeaturePages(tile: TileStyleRecord): Promise<void> {
    const cat = tile.allCatalog;
    if (
      !tile.alive ||
      tile.reg.featureDescriptor === undefined ||
      cat === null ||
      cat === undefined ||
      !this._doesGlobalTransformCoverModel(tile.reg.modelId)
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
    const toFetch: {
      sel: FeaturePageSelector;
      isFine: boolean;
      clusterSlots: Uint32Array;
      handle: ResidentPageHandle | undefined;
    }[] = [];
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

  private _launchFeaturePageFetch(
    tile: TileStyleRecord,
    requests: readonly {
      sel: FeaturePageSelector;
      isFine: boolean;
      clusterSlots: Uint32Array;
      handle: ResidentPageHandle | undefined;
    }[],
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
    requests: readonly {
      sel: FeaturePageSelector;
      isFine: boolean;
      clusterSlots: Uint32Array;
      handle: ResidentPageHandle | undefined;
    }[],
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
      const op = this._resources.requestNativeStream({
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
        this._doesGlobalTransformCoverModel(tile.reg.modelId);
      if (
        !tile.alive ||
        (!allowedByPrefetch &&
          !tile.styledGeometries.get(req.sel.geometry)?.has(req.sel.set) &&
          !tile.destructionBindings.get(req.sel.geometry)?.has(req.sel.set))
      ) {
        continue;
      }
      // Strictly verify exact physical page identity before writing GPU clusterDirectory or arena spans.
      if (req.handle !== undefined && !this._pagePool.isPageAlive(req.handle)) {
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
        let clusterMap: Map<number, import('./NaniteFeatureStylePool.js').DecodedClusterFeatureBinding>;
        try {
          clusterMap = this._pool.ingestDecodedMzftPage(decoded.bytes, decoded.version, decoded.localCount);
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
            this._pool.freeSpan(binding.poolSpanWord, binding.poolSpanLength);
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

      if (req.handle !== undefined && !this._pagePool.isPageAlive(req.handle)) {
        for (const span of spans) {
          this._pool.freeSpan(span.word, span.length);
        }
        continue;
      }

      if (updates.length > 0) {
        const wrote = this._pagePool.writeClusterFeatureBindings(updates, req.handle);
        if (!wrote) {
          for (const span of spans) {
            this._pool.freeSpan(span.word, span.length);
          }
          continue;
        }
      }
      const prevBound = tile.boundPages.get(key);
      if (prevBound !== undefined) {
        for (const span of prevBound.spans) {
          this._pool.freeSpan(span.word, span.length);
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
      if (tile.transformActive && req.sel.set === tile.transformSet && this._transformPass !== undefined) {
        this._enqueuePageForReduce(tile, key, req.sel.geometry, req.clusterSlots, req.handle);
      }
      boundAny = true;
    }

    // For async streaming page MZFT binds, only clear HZB history if this tile has feature-level
    // hide/transparency patches that can open new holes in existing occluders. Pure transform/explode
    // page binds keep Two-Pass HZB history intact and only trigger a lightweight reselect so newly
    // bound clusters adopt their exact feature matrices without stalling HZB or TAA convergence.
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
            outlineDirty: this._pool.hasActiveOutlines,
            styleDirty: false,
            reselectOnly: true,
          }
        : {
            occlusionDirty: boundAny,
            outlineDirty: boundAny && this._pool.hasActiveOutlines,
            styleDirty: boundAny,
          };
    if (notifyAsync && boundAny) {
      this._onAsyncMutation(outcome);
    }
    return { ...outcome, failed: failedAny };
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

  private _hasTileManualTransforms(tile: TileStyleRecord): boolean {
    if (tile.modelPatch?.transform !== undefined) {
      return true;
    }
    for (const patch of tile.componentPatches.values()) {
      if (patch.transform !== undefined) {
        return true;
      }
    }
    for (const bucket of tile.featurePatches.values()) {
      if (bucket.patch.transform !== undefined) {
        return true;
      }
    }
    return false;
  }

  private _collectManualTransforms(
    tile: TileStyleRecord,
    set: number,
    localCount: number,
    scopedComponent?: number
  ): Map<number, NormalizedModelFeatureTransform> {
    const out = new Map<number, NormalizedModelFeatureTransform>();
    const baseTransform =
      (scopedComponent !== undefined ? tile.componentPatches.get(scopedComponent)?.transform : undefined) ??
      tile.modelPatch?.transform;
    if (baseTransform !== undefined) {
      for (let i = 0; i < localCount; i++) {
        out.set(i, baseTransform);
      }
    }
    // Apply tile-wide feature transforms first (never clobbered by unrelated component-scoped patches).
    for (const [key, bucket] of tile.featurePatches) {
      if (bucket.scopedComponent !== undefined) {
        continue;
      }
      if (bucket.set === set && bucket.patch.transform !== undefined) {
        const localId = Number(key.split(':').at(-1));
        if (Number.isInteger(localId) && localId >= 0 && localId < localCount) {
          out.set(localId, bucket.patch.transform);
        }
      }
    }
    // Apply component-scoped feature transforms on top for this specific component only.
    if (scopedComponent !== undefined) {
      for (const [key, bucket] of tile.featurePatches) {
        if (bucket.scopedComponent !== scopedComponent) {
          continue;
        }
        if (bucket.set === set && bucket.patch.transform !== undefined) {
          const localId = Number(key.split(':').at(-1));
          if (Number.isInteger(localId) && localId >= 0 && localId < localCount) {
            out.set(localId, bucket.patch.transform);
          }
        }
      }
    }
    return out;
  }

  private async _ensureAllCatalog(tile: TileStyleRecord): Promise<void> {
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
      ? this._resources.requestNativeStream({
          action: 'resolveFeatureTargets',
          ...desc,
          queries: [{ kind: 'all' }],
        })
      : undefined;
    const opBounds = needBounds
      ? this._resources.requestNativeStream({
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

  private _enqueuePageForReduce(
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
    if (this._transformPass === undefined || clusterSlots.length === 0) {
      return;
    }
    const repComp = tile.compsByGeom.get(geometry)?.[0] ?? 0;
    const batch: { clusterSlot: number; compIndex: number; ownerHandle?: ResidentPageHandle | undefined }[] =
      new Array(clusterSlots.length);
    for (let i = 0; i < clusterSlots.length; i++) {
      batch[i] = { clusterSlot: clusterSlots[i]!, compIndex: repComp, ownerHandle };
    }
    this._transformPass.enqueueBoundClusters(tile.reg.modelId, batch);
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
        this._transformPass.enqueueBoundClusters(extra.key, exBatch);
      }
    }
    tile.reducedPages.add(key);
  }

  private _releaseExtraPlacementTransforms(tile: TileStyleRecord): void {
    if (tile.extraPlacementTransforms.size === 0) {
      return;
    }
    const baseLocalCount = tile.transformBaseLocalCount || tile.transformLocalCount;
    for (const extra of tile.extraPlacementTransforms.values()) {
      this._transformPass?.removeTile(extra.key);
      if (extra.transformOnlyHeaderWordOffset !== 0) {
        this._pool.freeFeatureHeader(extra.transformOnlyHeaderWordOffset);
      }
      if (extra.transformTableWordOffset !== 0 && baseLocalCount > 0) {
        this._pool.freeTransformTable(extra.transformTableWordOffset, baseLocalCount);
      }
    }
    tile.extraPlacementTransforms.clear();
  }

  private _releaseVirtualPlacementTransforms(tile: TileStyleRecord): void {
    if (tile.virtualPlacementTransforms.size === 0) {
      return;
    }
    for (const vp of tile.virtualPlacementTransforms.values()) {
      if (vp.headerWordOffset !== 0) {
        this._pool.freeFeatureHeader(vp.headerWordOffset);
      }
    }
    tile.virtualPlacementTransforms.clear();
  }

  private _releaseOwnFeatureMap(state: ComponentGpuState): void {
    for (const entry of state.ownStyleEntries.values()) {
      this._pool.releaseOutlineGroup(entry.outlineGroupId);
      this._pool.freeStyleRecord(entry.wordOffset);
    }
    state.ownStyleEntries.clear();
    if (state.ownHeaderWordOffset !== 0) {
      this._pool.freeFeatureHeader(state.ownHeaderWordOffset);
      state.ownHeaderWordOffset = 0;
    }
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
