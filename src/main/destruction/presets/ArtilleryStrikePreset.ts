import type {
  BatchFractureVolumeResult,
  DestructionCenterSpace,
  DestructionMaterialFilter,
} from '../../../shared/destruction/DestructionVolumeProtocol.js';
import type { DestructionMaterialKind } from '../../../shared/destruction/DestructionMaterialPresets.js';
import type { RbVec3 } from '../../../shared/protocol/RigidBodyProtocol.js';
import type { DestructionWorldHandle } from '../DestructionWorldHandle.js';

export interface ArtilleryStrikeOptions {
  /** Strike center (default `[0, 0, 120]` in anchorRelative ENU meters). */
  readonly center?: RbVec3 | undefined;
  readonly centerSpace?: DestructionCenterSpace | undefined;
  /** Breach sphere radius in meters (default `18`). */
  readonly radius?: number | undefined;
  /** Fraction of intact targets in the blast sphere to destroy in (0, 1] (default `0.5`). */
  readonly destructionRatio?: number | undefined;
  /** Optional deterministic seed for distance-weighted partial selection. */
  readonly selectionSeed?: number | undefined;
  /** Safety upper cap on architectural features shattered in the blast crater (default `24`). */
  readonly maxTargets?: number | undefined;
  /** Scale-adaptive shard density percentage in [0.05, 1.0] (overrides fixed pieceCount when set). */
  readonly fractureDensity?: number | undefined;
  /** Physical material preset override (`'auto'` infers glass/concrete/metal/masonry/wood per feature). */
  readonly material?: DestructionMaterialKind | undefined;
  /** Fallback absolute pieces per fractured feature when fractureDensity is omitted (default `14`). */
  readonly pieceCount?: number | undefined;
  /** Radial blast field strength (default `28`). */
  readonly blastStrength?: number | undefined;
  /** Optional vertical lift override for the shockwave field (default `blastStrength * 0.10`). */
  readonly upwardLift?: number | undefined;
  readonly materialFilter?: DestructionMaterialFilter | undefined;
  /** Whether to trigger structural support-graph cascading collapse above the breach (default `true`). */
  readonly triggerSupportCollapse?: boolean | undefined;
  readonly fieldId?: number | undefined;
}

/**
 * High-energy directional artillery strike preset:
 * carves a jagged crater across nearby facade glass & solid structural members, detonates a
 * one-shot radial shockwave in the Rapier3D WASM world, and optionally cascades unsupported spans.
 */
export async function runArtilleryStrikePreset(
  world: DestructionWorldHandle,
  options: ArtilleryStrikeOptions = {}
): Promise<BatchFractureVolumeResult> {
  const center: RbVec3 = options.center ?? [0, 0, 120];
  const centerSpace: DestructionCenterSpace = options.centerSpace ?? 'anchorRelative';
  const radius = options.radius ?? 18;
  const destructionRatio = options.destructionRatio ?? 0.5;
  const maxTargets = options.maxTargets ?? 24;
  const pieceCount = options.pieceCount ?? 14;
  const fractureDensity = options.fractureDensity;
  const blastStrength = options.blastStrength ?? 28;
  const fieldId = options.fieldId ?? 1001;

  return await world.fractureVolume({
    query: {
      shape: 'sphere',
      center,
      centerSpace,
      radius,
      materialFilter: options.materialFilter ?? 'all',
      destructionRatio,
      ...(options.selectionSeed === undefined ? {} : { selectionSeed: options.selectionSeed }),
      maxTargets,
      excludeDestroyed: true,
    },
    fracture: {
      pattern: 'auto',
      ...(options.material === undefined ? {} : { material: options.material }),
      pieceCount,
      ...(fractureDensity === undefined ? {} : { fractureDensity }),
      impulse: Math.min(40, blastStrength * 0.65),
      angularImpulse: 14,
      allowSecondaryFracture: true,
      maxFractureLevel: 2,
    },
    field: {
      id: fieldId,
      kind: 'radialBlast',
      center,
      centerSpace,
      radius: Math.max(radius * 3.5, 80),
      strength: blastStrength,
      upwardLift: options.upwardLift ?? blastStrength * 0.1,
      angularStrength: 0.9,
      falloff: 'smoothstep',
      oneShot: true,
    },
    triggerSupportCollapse: options.triggerSupportCollapse ?? true,
    maxCollapseTargets: 8,
  });
}
