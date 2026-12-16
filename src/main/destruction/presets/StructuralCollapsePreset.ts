import type {
  BatchFractureVolumeResult,
  DestructionCenterSpace,
} from '../../../shared/destruction/DestructionVolumeProtocol.js';
import type { DestructionMaterialKind } from '../../../shared/destruction/DestructionMaterialPresets.js';
import type { RbVec3 } from '../../../shared/protocol/RigidBodyProtocol.js';
import type { DestructionWorldHandle } from '../DestructionWorldHandle.js';

export interface StructuralCollapseOptions {
  /** Base breach slab center in anchorRelative ENU meters (default `[0, 0, 18]`). */
  readonly center?: RbVec3 | undefined;
  readonly centerSpace?: DestructionCenterSpace | undefined;
  /** Breach horizontal radius in meters (default `32`). */
  readonly radius?: number | undefined;
  /** Breach slab thickness in meters (default `16`). */
  readonly slabHeight?: number | undefined;
  /** Fraction of intact base load-bearing targets demolished in (0, 1] (default `0.45`). */
  readonly destructionRatio?: number | undefined;
  /** Scale-adaptive shard density percentage in [0.05, 1.0] per demolished member. */
  readonly fractureDensity?: number | undefined;
  /** Physical material preset override (`'auto'` infers glass/concrete/metal/masonry/wood per feature). */
  readonly material?: DestructionMaterialKind | undefined;
  /** Safety upper cap on base structural targets demolished in the initial detonation (default `20`). */
  readonly maxBaseTargets?: number | undefined;
  /** Maximum unsupported upper features scheduled for cascading collapse (default `14`). */
  readonly maxCollapseTargets?: number | undefined;
  readonly fieldId?: number | undefined;
}

/**
 * Controlled demolition / base-support collapse preset:
 * shatters load-bearing lower-story members within a horizontal slab, detaches unsupported upper
 * components via `StructuralSupportGraph` in hop-ordered cascade waves, and lets Rapier3D gravity +
 * impact auto-fracture pulverize falling slabs upon hitting the ground.
 */
export async function runStructuralCollapsePreset(
  world: DestructionWorldHandle,
  options: StructuralCollapseOptions = {}
): Promise<BatchFractureVolumeResult> {
  const center: RbVec3 = options.center ?? [0, 0, 18];
  const centerSpace: DestructionCenterSpace = options.centerSpace ?? 'anchorRelative';
  const radius = options.radius ?? 32;
  const slabHeight = options.slabHeight ?? 16;
  const destructionRatio = options.destructionRatio ?? 0.45;
  const fractureDensity = options.fractureDensity;
  const fieldId = options.fieldId ?? 1003;

  return await world.fractureVolume({
    query: {
      shape: 'slab',
      center,
      centerSpace,
      radius,
      height: slabHeight,
      materialFilter: 'all',
      destructionRatio,
      maxTargets: options.maxBaseTargets ?? 20,
      excludeDestroyed: true,
    },
    fracture: {
      pattern: 'auto',
      ...(options.material === undefined ? {} : { material: options.material }),
      pieceCount: 12,
      ...(fractureDensity === undefined ? {} : { fractureDensity }),
      impulse: 12,
      angularImpulse: 8,
      allowSecondaryFracture: true,
      maxFractureLevel: 2,
    },
    field: {
      id: fieldId,
      kind: 'radialBlast',
      center,
      centerSpace,
      radius: Math.max(radius * 2.2, 65),
      strength: 18,
      upwardLift: 6,
      angularStrength: 0.6,
      falloff: 'smoothstep',
      oneShot: true,
    },
    triggerSupportCollapse: true,
    maxCollapseTargets: options.maxCollapseTargets ?? 14,
  });
}
