import type { Matrix4 } from '@cesium/core';
import type { DecodedFeatureBounds, FeatureDescriptor } from '../../../../shared/nanite/NativeStream.js';
import type {
  ModelColorMode,
  NormalizedModelFeatureStylePatch,
  NormalizedModelFeatureTransform,
  NormalizedModelHighlightStyle,
  NormalizedModelOutlineStyle,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NaniteFeatureStylePool, ResolvedGpuStyle } from './NaniteFeatureStylePool.js';
import type { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import type { ResidentPageHandle } from './NanitePagePool.js';
import type { NaniteInstanceHandle } from './NaniteSceneTable.js';

export interface StyleComponentBinding {
  readonly component: number;
  readonly geometry: number;
  readonly modelMatrix: Matrix4;
  readonly baseBlend: boolean;
  readonly baseAlpha: number;
  readonly baseVisible?: boolean | undefined;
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
  isComponentHlodVisible?(component: number): boolean;
  onComponentStyleOverrideChanged?(component: number, active: boolean): void;
  onModelStyleOverrideChanged?(active: boolean): void;
}

export interface StoredStyleLayer {
  show?: boolean | undefined;
  color?: readonly [number, number, number] | undefined;
  colorMode?: ModelColorMode | undefined;
  alpha?: number | undefined;
  highlight?: NormalizedModelHighlightStyle | undefined;
  outline?: NormalizedModelOutlineStyle | undefined;
  transform?: NormalizedModelFeatureTransform | undefined;
}

export interface BoundFeaturePage {
  readonly geometry: number;
  readonly set: number;
  readonly clusterSlots: Uint32Array;
  readonly handle: ResidentPageHandle | undefined;
  readonly spans: readonly { readonly word: number; readonly length: number }[];
}

export interface InflightFeaturePage {
  readonly clusterSlots: Uint32Array;
  readonly handle: ResidentPageHandle | undefined;
  readonly promise: Promise<boolean>;
}

export interface ComponentGpuState {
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

export interface FeaturePatchBucket {
  readonly set: number;
  readonly localCount: number;
  readonly patch: StoredStyleLayer;
  readonly constantComponents: readonly number[];
  readonly constantGeometries: readonly number[];
  readonly pagedGeometries: readonly number[];
  readonly scopedComponent: number | undefined;
  readonly scopedGeometry: number | undefined;
}

export interface TileAllFeatureCatalog {
  readonly set: number;
  readonly localCount: number;
  readonly constantComponents: readonly number[];
  readonly constantGeometries: readonly number[];
  readonly constantGeometryLocalIds?: ReadonlyMap<number, number> | undefined;
  readonly pagedGeometries: readonly number[];
}

export interface ExtraPlacementTransformState {
  readonly key: string;
  readonly component: number;
  readonly geometry: number;
  transformTableWordOffset: number;
  transformOnlyHeaderWordOffset: number;
  lastManualSignature: string;
}

export interface VirtualPlacementTransformState {
  readonly component: number;
  readonly geometry: number;
  readonly sourceLocalId: number;
  readonly virtualLocalId: number;
  headerWordOffset: number;
}

export type DestructionFeatureBucket = Omit<FeaturePatchBucket, 'patch'>;

export interface PreparedNaniteDestructionMask {
  readonly modelId: number;
  readonly registration: StyleTileRegistration;
  readonly components: ReadonlySet<number>;
  readonly features: ReadonlyMap<string, DestructionFeatureBucket>;
  readonly dirtyComponents: ReadonlySet<number>;
  readonly bindings: ReadonlyMap<number, number>;
}

export interface StyleMutationOutcome {
  readonly occlusionDirty: boolean;
  readonly outlineDirty: boolean;
  readonly styleDirty: boolean;
  readonly reselectOnly?: boolean;
  /** True when a destruction mask only hid/updated pure translucent glass (never touches opaque HZB or static facade motion). */
  readonly glassOnlyDestruction?: boolean;
}

export const EMPTY_STYLE_OUTCOME: StyleMutationOutcome = {
  occlusionDirty: false,
  outlineDirty: false,
  styleDirty: false,
};

export interface TileStyleRecord {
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
  instanceExplodeComponents: readonly number[] | undefined;
  instanceExplodeLocalIds: readonly number[] | undefined;
  instanceExplodeApplied: boolean;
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

export function matricesNearlyEqual(a: Matrix4, b: Matrix4): boolean {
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

export function matrix4MaxLinearScale(m: Matrix4): number {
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

export function manualTransformSignature(map: ReadonlyMap<number, NormalizedModelFeatureTransform>): string {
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

export function applyPatchToLayer(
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

export function mergeLayers(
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

export function hasAnyResolvedOverride(s: ResolvedGpuStyle): boolean {
  return (
    s.destroyed === true ||
    s.show !== undefined ||
    s.color !== undefined ||
    s.alpha !== undefined ||
    s.highlight !== undefined ||
    s.outline !== undefined
  );
}

export function pageBindingKey(isFine: boolean, geometry: number, pageIndex: number, set: number): string {
  return `${isFine ? 'f' : 'b'}:${geometry}:${pageIndex}:${set}`;
}

export function hasTileManualTransforms(tile: TileStyleRecord): boolean {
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

export function collectManualTransforms(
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

export function releaseExtraPlacementTransforms(
  pool: NaniteFeatureStylePool,
  transformPass: NaniteFeatureTransformPass | undefined,
  tile: TileStyleRecord
): void {
  if (tile.extraPlacementTransforms.size === 0) {
    return;
  }
  const baseLocalCount = tile.transformBaseLocalCount || tile.transformLocalCount;
  for (const extra of tile.extraPlacementTransforms.values()) {
    transformPass?.removeTile(extra.key);
    if (extra.transformOnlyHeaderWordOffset !== 0) {
      pool.freeFeatureHeader(extra.transformOnlyHeaderWordOffset);
    }
    if (extra.transformTableWordOffset !== 0 && baseLocalCount > 0) {
      pool.freeTransformTable(extra.transformTableWordOffset, baseLocalCount);
    }
  }
  tile.extraPlacementTransforms.clear();
}

export function releaseVirtualPlacementTransforms(
  pool: NaniteFeatureStylePool,
  tile: TileStyleRecord
): void {
  if (tile.virtualPlacementTransforms.size === 0) {
    return;
  }
  for (const vp of tile.virtualPlacementTransforms.values()) {
    if (vp.headerWordOffset !== 0) {
      pool.freeFeatureHeader(vp.headerWordOffset);
    }
  }
  tile.virtualPlacementTransforms.clear();
}

export function releaseOwnFeatureMap(pool: NaniteFeatureStylePool, state: ComponentGpuState): void {
  for (const entry of state.ownStyleEntries.values()) {
    pool.releaseOutlineGroup(entry.outlineGroupId);
    pool.freeStyleRecord(entry.wordOffset);
  }
  state.ownStyleEntries.clear();
  if (state.ownHeaderWordOffset !== 0) {
    pool.freeFeatureHeader(state.ownHeaderWordOffset);
    state.ownHeaderWordOffset = 0;
  }
  if (state.ownMapWordOffset !== 0) {
    pool.freeSpan(state.ownMapWordOffset, state.ownMapLocalCount);
    state.ownMapWordOffset = 0;
    state.ownMapLocalCount = 0;
  }
}

export function releaseComponentGpuResources(pool: NaniteFeatureStylePool, state: ComponentGpuState): void {
  releaseOwnFeatureMap(pool, state);
  if (state.instOutlineGroupId > 0) {
    pool.releaseOutlineGroup(state.instOutlineGroupId);
    state.instOutlineGroupId = 0;
  }
  if (state.instStyleWordOffset !== 0) {
    pool.freeStyleRecord(state.instStyleWordOffset);
    state.instStyleWordOffset = 0;
  }
}
