import type { ResolvedFracturePattern } from '../protocol/FeatureFractureProtocol.js';
import {
  BUILTIN_DESTRUCTION_MATERIALS,
  deriveDestructionPhysics,
  isBuiltinDestructionMaterialId,
  isValidDestructionMaterialId,
  type BuiltinDestructionMaterialId,
  type DestructionMaterialId,
  type DestructionMaterialSelector,
} from './DestructionMaterialProtocol.js';

/** User-selectable destruction material selector (`'auto'`, any of the 22 built-in BIM IDs, or a custom registered ID). */
export type DestructionMaterialKind = DestructionMaterialSelector;

/** Concrete physical destruction material ID resolved for slicing, rigid-body solver, and damage rules. */
export type ResolvedDestructionMaterial = DestructionMaterialId;

/** Legacy 5 base architectural material identifiers preserved for strict backward compatibility. */
export type LegacyBaseDestructionMaterial = 'glass' | 'concrete' | 'metal' | 'masonry' | 'wood';

export interface DestructionMaterialPreset {
  readonly kind: ResolvedDestructionMaterial;
  readonly label: string;
  /** Default geometric cleavage strategy when user selects `pattern: 'auto'`. */
  readonly defaultPattern: ResolvedFracturePattern;
  /** Relative material density used to derive piece mass from closed shard volume. */
  readonly density: number;
  /** Rigid-body coefficient of restitution in [0, 1]. */
  readonly restitution: number;
  /** Rigid-body sliding friction coefficient. */
  readonly friction: number;
  /** Rigid-body linear air damping (kept low so freefall feels crisp). */
  readonly linearDamping: number;
  /** Rigid-body angular air damping. */
  readonly angularDamping: number;
  /** Scale multiplier applied to piece count when slicing by density percentage (e.g. metal tears into few large segments). */
  readonly pieceCountMultiplier: number;
  /** Maximum shard cap per fracture event for this material (prevents ductile metal from pulverizing into dust). */
  readonly maxPiecesCap: number;
  /**
   * Multiplier on the base auto-fracture impulse threshold (`glassMinImpulse` for glass,
   * `solidMinImpulse` for opaque materials). Higher values make the material resist impact shattering.
   */
  readonly impactThresholdMultiplier: number;
  /** Default linear RGBA tint for exposed interior fracture cross-sections when not explicitly overridden. */
  readonly defaultInteriorColor: readonly [number, number, number, number];
}

export const DESTRUCTION_MATERIAL_KINDS: readonly ('auto' | LegacyBaseDestructionMaterial)[] = Object.freeze([
  'auto',
  'glass',
  'concrete',
  'metal',
  'masonry',
  'wood',
]);

export const RESOLVED_DESTRUCTION_MATERIALS: readonly LegacyBaseDestructionMaterial[] = Object.freeze([
  'glass',
  'concrete',
  'metal',
  'masonry',
  'wood',
]);

/** Built-in legacy 5 architectural physical material presets (preserved verbatim for backward compatibility). */
export const DESTRUCTION_MATERIAL_PRESETS: Readonly<
  Record<LegacyBaseDestructionMaterial, DestructionMaterialPreset>
> = Object.freeze({
  glass: Object.freeze({
    kind: 'glass',
    label: '玻璃 (Glass)',
    defaultPattern: 'radialGlass',
    density: 1.4,
    restitution: 0.34,
    friction: 0.45,
    linearDamping: 0.012,
    angularDamping: 0.025,
    pieceCountMultiplier: 1.0,
    maxPiecesCap: 128,
    impactThresholdMultiplier: 1.0,
    defaultInteriorColor: Object.freeze([0.58, 0.78, 0.92, 0.48] as const),
  }),
  concrete: Object.freeze({
    kind: 'concrete',
    label: '混凝土 (Concrete)',
    defaultPattern: 'voronoiSolid',
    density: 2.4,
    restitution: 0.14,
    friction: 0.82,
    linearDamping: 0.008,
    angularDamping: 0.03,
    pieceCountMultiplier: 0.92,
    maxPiecesCap: 128,
    impactThresholdMultiplier: 1.0,
    defaultInteriorColor: Object.freeze([0.48, 0.49, 0.51, 1.0] as const),
  }),
  metal: Object.freeze({
    kind: 'metal',
    label: '金属钢铝 (Metal)',
    defaultPattern: 'voronoiSolid',
    density: 4.2,
    restitution: 0.46,
    friction: 0.42,
    linearDamping: 0.006,
    angularDamping: 0.015,
    pieceCountMultiplier: 0.28,
    maxPiecesCap: 10,
    impactThresholdMultiplier: 7.0,
    defaultInteriorColor: Object.freeze([0.72, 0.76, 0.81, 1.0] as const),
  }),
  masonry: Object.freeze({
    kind: 'masonry',
    label: '砖石 (Masonry)',
    defaultPattern: 'voronoiSolid',
    density: 2.1,
    restitution: 0.18,
    friction: 0.78,
    linearDamping: 0.01,
    angularDamping: 0.03,
    pieceCountMultiplier: 1.15,
    maxPiecesCap: 128,
    impactThresholdMultiplier: 0.65,
    defaultInteriorColor: Object.freeze([0.64, 0.6, 0.54, 1.0] as const),
  }),
  wood: Object.freeze({
    kind: 'wood',
    label: '木材 (Wood)',
    defaultPattern: 'woodSplinter',
    density: 0.75,
    restitution: 0.28,
    friction: 0.62,
    linearDamping: 0.018,
    angularDamping: 0.035,
    pieceCountMultiplier: 0.78,
    maxPiecesCap: 48,
    impactThresholdMultiplier: 0.8,
    defaultInteriorColor: Object.freeze([0.62, 0.46, 0.3, 1.0] as const),
  }),
});

const LEGACY_PRESET_MAP = DESTRUCTION_MATERIAL_PRESETS as Readonly<
  Record<string, DestructionMaterialPreset | undefined>
>;

export function isDestructionMaterialKind(value: unknown): value is DestructionMaterialKind {
  return value === 'auto' || isBuiltinDestructionMaterialId(value);
}

export function isResolvedDestructionMaterial(value: unknown): value is ResolvedDestructionMaterial {
  return isValidDestructionMaterialId(value);
}

/**
 * Look up the immutable physical preset record for a resolved destruction material.
 * Preserves the exact legacy 5-material calibration and derives compatible presets for all 22 built-in BIM IDs.
 */
export function getDestructionMaterialPreset(
  material: ResolvedDestructionMaterial
): DestructionMaterialPreset {
  const legacy = LEGACY_PRESET_MAP[material];
  if (legacy !== undefined) {
    return legacy;
  }
  const snap = isBuiltinDestructionMaterialId(material)
    ? BUILTIN_DESTRUCTION_MATERIALS[material as BuiltinDestructionMaterialId]
    : BUILTIN_DESTRUCTION_MATERIALS.concrete;
  const derived = deriveDestructionPhysics(snap);
  return Object.freeze({
    kind: snap.id,
    label: snap.label,
    defaultPattern: derived.defaultPattern,
    density: derived.densityTons,
    restitution: snap.properties.restitution,
    friction: snap.properties.friction,
    linearDamping: derived.linearDamping,
    angularDamping: derived.angularDamping,
    pieceCountMultiplier: derived.pieceCountMultiplier,
    maxPiecesCap: derived.maxPiecesCap,
    impactThresholdMultiplier: derived.impactThresholdMultiplier,
    defaultInteriorColor: snap.fallbackInteriorRgba,
  });
}

/**
 * Infer the best matching architectural physical material preset when `material` is `'auto'`.
 * Uses translucency and linear base color heuristics consistent with PBR architectural palettes.
 */
export function resolveDestructionMaterial(
  requested: DestructionMaterialKind | undefined,
  translucent: boolean,
  exteriorColor?: readonly [number, number, number, number]
): ResolvedDestructionMaterial {
  if (requested !== undefined && requested !== 'auto' && isResolvedDestructionMaterial(requested)) {
    return requested;
  }
  if (translucent) {
    return 'glass';
  }
  if (exteriorColor !== undefined) {
    const r = exteriorColor[0];
    const g = exteriorColor[1];
    const b = exteriorColor[2];
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    // Warm timber tones -> wood
    if (r > g * 1.12 && g > b * 1.12 && lum > 0.14 && lum < 0.75) {
      return 'wood';
    }
    // Cool brushed steel, anodized aluminum mullions, and metallic shadow-box panels -> metal
    const coolBias = b - r;
    if ((coolBias >= 0.065 && lum >= 0.55) || (coolBias >= 0.09 && lum >= 0.12)) {
      return 'metal';
    }
    // Light architectural stone / cladding panels -> masonry
    if (lum >= 0.58) {
      return 'masonry';
    }
  }
  return 'concrete';
}
