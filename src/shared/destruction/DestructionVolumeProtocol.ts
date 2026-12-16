import type { RbVec3 } from '../protocol/RigidBodyProtocol.js';
import {
  readFeatureFractureOptions,
  type FeatureFractureOptions,
  type FeatureFractureResult,
  type NormalizedFeatureFractureOptions,
  type ReadFeatureFractureOptionsContext,
} from '../protocol/FeatureFractureProtocol.js';
import {
  readPhysicsFieldDesc,
  type NormalizedPhysicsFieldDesc,
  type PhysicsFieldOptions,
} from '../fields/FieldTypes.js';

export type DestructionVolumeShape = 'sphere' | 'cylinder' | 'slab';
export type DestructionMaterialFilter = 'all' | 'glass' | 'solid';
export type DestructionCenterSpace = 'ecef' | 'anchorRelative';

export interface DestructionVolumeQueryOptions {
  readonly shape: DestructionVolumeShape;
  readonly center: RbVec3;
  readonly centerSpace?: DestructionCenterSpace | undefined;
  readonly radius: number;
  /** Vertical half-height for cylinders or slab height span [center.z - height/2, center.z + height/2]. */
  readonly height?: number | undefined;
  readonly materialFilter?: DestructionMaterialFilter | undefined;
  /** Fraction of intact targets in the volume to destroy in (0, 1] (default `1.0`). */
  readonly destructionRatio?: number | undefined;
  /** Optional deterministic seed for distance-weighted partial selection when destructionRatio < 1. */
  readonly selectionSeed?: number | undefined;
  /** Safety upper cap on selected targets even when destructionRatio * matched exceeds it (default `16`). */
  readonly maxTargets?: number | undefined;
  readonly modelIds?: readonly number[] | undefined;
  readonly excludeDestroyed?: boolean | undefined;
}

export interface NormalizedDestructionVolumeQuery {
  readonly shape: DestructionVolumeShape;
  readonly center: RbVec3;
  readonly centerSpace: DestructionCenterSpace;
  readonly radius: number;
  readonly height: number;
  readonly materialFilter: DestructionMaterialFilter;
  readonly destructionRatio: number;
  readonly selectionSeed?: number | undefined;
  readonly maxTargets: number;
  readonly modelIds?: readonly number[] | undefined;
  readonly excludeDestroyed: boolean;
}

export interface SpatialFeatureCandidate {
  readonly modelId: number;
  readonly featureId?: number | bigint | undefined;
  readonly set: number;
  readonly localId: number;
  readonly component: number;
  readonly geometry: number;
  readonly translucent: boolean;
  readonly centerEcef: RbVec3;
  readonly halfExtents: RbVec3;
  readonly distance: number;
}

export interface BatchFractureVolumeOptions {
  readonly query: DestructionVolumeQueryOptions;
  readonly fracture?: FeatureFractureOptions | undefined;
  /** Optional physics field (e.g. oneShot radialBlast) triggered once batch mounts commit. */
  readonly field?: PhysicsFieldOptions | undefined;
  /** Whether to evaluate the local structural SupportGraph and schedule cascading collapse. */
  readonly triggerSupportCollapse?: boolean | undefined;
  readonly maxCollapseTargets?: number | undefined;
}

export interface NormalizedBatchFractureVolumeOptions {
  readonly query: NormalizedDestructionVolumeQuery;
  readonly fracture: NormalizedFeatureFractureOptions;
  readonly field?: NormalizedPhysicsFieldDesc | undefined;
  readonly triggerSupportCollapse: boolean;
  readonly maxCollapseTargets: number;
}

export interface BatchFractureVolumeResult {
  readonly matched: number;
  readonly fractured: number;
  readonly totalPieces: number;
  readonly collapseScheduled: number;
  readonly results: readonly FeatureFractureResult[];
}

const VALID_SHAPES = new Set<DestructionVolumeShape>(['sphere', 'cylinder', 'slab']);
const VALID_MATERIALS = new Set<DestructionMaterialFilter>(['all', 'glass', 'solid']);
const VALID_SPACES = new Set<DestructionCenterSpace>(['ecef', 'anchorRelative']);

function _readFinite(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${label} must be a finite number in [${min}, ${max}].`);
  }
  return value;
}

function _readVec3(value: unknown, label: string): RbVec3 {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${label} must be a 3-element numeric tuple.`);
  }
  const x = value[0];
  const y = value[1];
  const z = value[2];
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    typeof z !== 'number' ||
    !Number.isFinite(z)
  ) {
    throw new TypeError(`${label} must contain finite numbers.`);
  }
  return [x, y, z];
}

/** Validate and normalize a spatial destruction volume query at API / Worker ingress. */
export function readDestructionVolumeQuery(value: unknown): NormalizedDestructionVolumeQuery {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('DestructionVolumeQueryOptions must be a plain object.');
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.shape !== 'string' || !VALID_SHAPES.has(raw.shape as DestructionVolumeShape)) {
    throw new TypeError(`Unsupported destruction volume shape: ${String(raw.shape)}.`);
  }
  const shape = raw.shape as DestructionVolumeShape;
  const center = _readVec3(raw.center, 'center');
  const centerSpace: DestructionCenterSpace =
    raw.centerSpace === undefined ? 'anchorRelative' : (raw.centerSpace as DestructionCenterSpace);
  if (typeof centerSpace !== 'string' || !VALID_SPACES.has(centerSpace)) {
    throw new TypeError(`Unsupported destruction centerSpace: ${String(raw.centerSpace)}.`);
  }
  const radius = _readFinite(raw.radius, 0.25, 10_000, 'radius');
  const height =
    raw.height === undefined ? Math.min(10_000, radius * 2) : _readFinite(raw.height, 0.25, 10_000, 'height');
  const materialFilter: DestructionMaterialFilter =
    raw.materialFilter === undefined ? 'all' : (raw.materialFilter as DestructionMaterialFilter);
  if (typeof materialFilter !== 'string' || !VALID_MATERIALS.has(materialFilter)) {
    throw new TypeError(`Unsupported materialFilter: ${String(raw.materialFilter)}.`);
  }
  const destructionRatio =
    raw.destructionRatio === undefined
      ? 1.0
      : _readFinite(raw.destructionRatio, 0.01, 1.0, 'destructionRatio');
  const selectionSeed =
    raw.selectionSeed === undefined
      ? undefined
      : Math.trunc(_readFinite(raw.selectionSeed, 0, 0xffffffff, 'selectionSeed')) >>> 0;
  const maxTargets =
    raw.maxTargets === undefined ? 16 : Math.round(_readFinite(raw.maxTargets, 1, 128, 'maxTargets'));
  let modelIds: readonly number[] | undefined;
  if (raw.modelIds !== undefined) {
    if (!Array.isArray(raw.modelIds)) {
      throw new TypeError('modelIds must be an array of positive integers.');
    }
    const ids: number[] = [];
    for (let i = 0; i < raw.modelIds.length; i++) {
      const id = raw.modelIds[i];
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
        throw new RangeError('modelIds entries must be positive safe integers.');
      }
      ids.push(id);
    }
    modelIds = ids;
  }
  const excludeDestroyed = raw.excludeDestroyed === undefined ? true : Boolean(raw.excludeDestroyed);

  return {
    shape,
    center,
    centerSpace,
    radius,
    height,
    materialFilter,
    destructionRatio,
    ...(selectionSeed === undefined ? {} : { selectionSeed }),
    maxTargets,
    ...(modelIds === undefined ? {} : { modelIds }),
    excludeDestroyed,
  };
}

/** Validate and normalize a batch volume fracture command. */
export function readBatchFractureVolumeOptions(
  value: unknown,
  materialContext?: ReadFeatureFractureOptionsContext
): NormalizedBatchFractureVolumeOptions {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('BatchFractureVolumeOptions must be a plain object.');
  }
  const raw = value as Record<string, unknown>;
  const query = readDestructionVolumeQuery(raw.query);
  const fracture = readFeatureFractureOptions(raw.fracture, materialContext);
  const field = raw.field === undefined ? undefined : readPhysicsFieldDesc(raw.field);
  const triggerSupportCollapse = Boolean(raw.triggerSupportCollapse);
  const maxCollapseTargets =
    raw.maxCollapseTargets === undefined
      ? 12
      : Math.round(_readFinite(raw.maxCollapseTargets, 1, 48, 'maxCollapseTargets'));

  return {
    query,
    fracture,
    ...(field === undefined ? {} : { field }),
    triggerSupportCollapse,
    maxCollapseTargets,
  };
}

/** Validate a BatchFractureVolumeResult returned from Scene Worker. */
export function readBatchFractureVolumeResult(value: unknown): BatchFractureVolumeResult {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Invalid BatchFractureVolumeResult.');
  }
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.matched !== 'number' ||
    typeof raw.fractured !== 'number' ||
    typeof raw.totalPieces !== 'number' ||
    typeof raw.collapseScheduled !== 'number' ||
    !Array.isArray(raw.results)
  ) {
    throw new TypeError('Malformed BatchFractureVolumeResult.');
  }
  return raw as unknown as BatchFractureVolumeResult;
}
