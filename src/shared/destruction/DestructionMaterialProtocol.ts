import { captureResourceFields } from '../data/ResourceRequest.js';
import type { ResolvedFracturePattern } from '../protocol/FeatureFractureProtocol.js';

/** 22 built-in architectural & BIM physical destruction material identifiers (first 5 retain legacy baseline compatibility). */
export type BuiltinDestructionMaterialId =
  | 'glass'
  | 'temperedGlass'
  | 'laminatedGlass'
  | 'concrete'
  | 'reinforcedConcrete'
  | 'mortar'
  | 'asphalt'
  | 'metal'
  | 'steel'
  | 'stainlessSteel'
  | 'aluminum'
  | 'copper'
  | 'masonry'
  | 'brick'
  | 'aeratedBlock'
  | 'stone'
  | 'ceramicTile'
  | 'wood'
  | 'plywood'
  | 'gypsum'
  | 'plastic'
  | 'insulation';

/** Any registered interactive destruction material ID (built-in or user-registered identifier, 1..64 chars). */
export type DestructionMaterialId = BuiltinDestructionMaterialId | (string & {});

/** Call-site material selector: `'auto'` follows bindings / fallback inference, or names a registered material ID. */
export type DestructionMaterialSelector = 'auto' | DestructionMaterialId;

/** Macroscopic fracture cleavage family shared across CPU slicers and GPU shard templates. */
export type DestructionFractureType = 'radial' | 'chunk' | 'splinter' | 'sheet';

/**
 * 6 universal physical calculation parameters shared across wind, blast, impact, collapse,
 * GPU 262K shatter pool, GPU Compute rigid bodies, and Rapier3D WASM rigid bodies.
 * Strictly decoupled from rendering PBR optics.
 */
export interface DestructionMaterialProperties {
  /** Bulk density in SI kg/m³ in `[50, 22000]` (converted internally to metric tons/m³ via `* 0.001`). */
  readonly density: number;
  /** Equivalent detachment/fracture load strength in kPa in `[0.5, 5000]` (`glass = 5.0` kPa baseline). */
  readonly strength: number;
  /** Brittleness in `[0, 1]` (`0` = ductile/tough tearing, `1` = brittle shattering). */
  readonly brittleness: number;
  /** Coefficient of restitution (bounciness) in `[0, 0.95]`. */
  readonly restitution: number;
  /** Contact sliding friction coefficient in `[0, 2.0]`. */
  readonly friction: number;
  /** Macroscopic fracture cleavage family. */
  readonly fractureType: DestructionFractureType;
}

/** Optional solver-level overrides (omitted by default; all values derive automatically from the 6 universal parameters). */
export interface DestructionMaterialOverrides {
  readonly gpuShardsPerPanel?: number | undefined;
  readonly maxPieces?: number | undefined;
  readonly dragScale?: number | undefined;
  readonly allowSecondaryFracture?: boolean | undefined;
  readonly loadBearing?: boolean | undefined;
}

/** Open physical simulation domain identifier (built-in `'rigidBody'`; external modules register `'fluid'`, `'cloth'`, etc.). */
export type MaterialPhysicsDomain = string;

export const RIGID_BODY_PHYSICS_DOMAIN = 'rigidBody' as const;

export interface DestructionMaterialDefinition {
  readonly id: DestructionMaterialId;
  /** Physical simulation domain (`'rigidBody'` for rigid-body & fracture materials). */
  readonly domain?: 'rigidBody' | undefined;
  readonly label?: string | undefined;
  /** Complete 6 universal physical parameters (composition/inheritance is performed by external modules). */
  readonly properties: DestructionMaterialProperties;
  readonly overrides?: DestructionMaterialOverrides | undefined;
  /** Optional fallback linear RGBA tint for untextured interior fracture cut faces (not a PBR material). */
  readonly fallbackInteriorRgba?: readonly [number, number, number, number] | undefined;
}

export interface DestructionMaterialPatch {
  readonly label?: string | undefined;
  readonly properties?: Partial<DestructionMaterialProperties> | undefined;
  readonly overrides?: DestructionMaterialOverrides | undefined;
  readonly fallbackInteriorRgba?: readonly [number, number, number, number] | undefined;
}

export interface DestructionMaterialSnapshot {
  readonly id: DestructionMaterialId;
  /** Physical simulation domain discriminator (`'rigidBody'` for fracture/rigid-body materials). */
  readonly domain: 'rigidBody';
  readonly label: string;
  readonly builtin: boolean;
  readonly revision: number;
  /** Internal GPU MaterialTable slot in `[0, 255]`. Not exported in user profiles. */
  readonly slot: number;
  readonly properties: Readonly<DestructionMaterialProperties>;
  readonly overrides: Readonly<DestructionMaterialOverrides>;
  readonly fallbackInteriorRgba: readonly [number, number, number, number];
}

export type DestructionMaterialBindingTarget =
  | { readonly kind: 'model'; readonly modelId: number }
  | { readonly kind: 'component'; readonly modelId: number; readonly component: number }
  | { readonly kind: 'feature'; readonly modelId: number; readonly featureId: number | bigint }
  | {
      readonly kind: 'materialClass';
      readonly materialClass: 'translucent' | 'opaque';
      readonly modelId?: number | undefined;
    };

export interface DestructionMaterialBindingRule {
  readonly target: DestructionMaterialBindingTarget;
  readonly materialId: DestructionMaterialId;
}

export interface SerializedDestructionMaterialBindingRule {
  readonly target:
    | { readonly kind: 'model'; readonly modelId: number }
    | { readonly kind: 'component'; readonly modelId: number; readonly component: number }
    | { readonly kind: 'feature'; readonly modelId: number; readonly featureId: string }
    | {
        readonly kind: 'materialClass';
        readonly materialClass: 'translucent' | 'opaque';
        readonly modelId?: number | undefined;
      };
  readonly materialId: DestructionMaterialId;
}

export interface DestructionMaterialProfileJson {
  readonly version: 1;
  readonly materials: readonly DestructionMaterialDefinition[];
  readonly bindings: readonly SerializedDestructionMaterialBindingRule[];
}

export interface DestructionMaterialSyncPayload {
  readonly revision: number;
  readonly materials: readonly DestructionMaterialSnapshot[];
  readonly bindings: readonly SerializedDestructionMaterialBindingRule[];
}

export interface DestructionMaterialChangeEvent {
  readonly kind: 'registered' | 'updated' | 'removed' | 'reset' | 'bindingChanged' | 'imported' | 'domainRegistered' | 'domainUnregistered';
  readonly domain?: MaterialPhysicsDomain | undefined;
  readonly materialId?: DestructionMaterialId | undefined;
  readonly revision: number;
}

/** Compact inline material snapshot sent from Scene Worker to Resource Worker per slice request (zero cross-worker race). */
export interface ResolvedSliceMaterialParams {
  readonly id: DestructionMaterialId;
  readonly slot: number;
  /** Density in engine internal metric tons/m³ (`densityKgM3 * 0.001`). */
  readonly densityTons: number;
  readonly strengthKpa: number;
  readonly brittleness: number;
  readonly restitution: number;
  readonly friction: number;
  readonly fractureType: DestructionFractureType;
  readonly defaultPattern: ResolvedFracturePattern;
  readonly pieceCountMultiplier: number;
  readonly maxPiecesCap: number;
  readonly shatterBurstScale: number;
  readonly linearDamping: number;
  readonly angularDamping: number;
  readonly dragScale: number;
  readonly impactBreakImpulse: number;
  readonly allowSecondaryFracture: boolean;
  readonly loadBearing: boolean;
  /** Optional parent rigid-body mass in internal metric tons so secondary fracture conserves mass by child volume. */
  readonly parentMassTons?: number | undefined;
  readonly fallbackInteriorRgba: readonly [number, number, number, number];
}

export interface DestructionGeometryMetrics {
  readonly volumeM3?: number | undefined;
  readonly projectedAreaM2?: number | undefined;
}

export interface DestructionEnvironmentMetrics {
  /** Ambient fluid density in kg/m³ (sea-level air = 1.225). */
  readonly fluidDensityKgPerM3?: number | undefined;
}

/** Deterministic solver-ready physical quantities derived from the 6 universal material parameters. */
export interface DerivedDestructionPhysics {
  /** Internal engine density in metric tons/m³ (`density * 0.001`). */
  readonly densityTons: number;
  /** Equivalent wind-detachment fatigue bond multiplier anchored at `glass = 5.0 kPa -> 1.0`. */
  readonly windBondFactor: number;
  /** Approximate critical wind speed in m/s at peak gust dynamic pressure (`C_p = 1.7`). */
  readonly criticalWindSpeedMps: number;
  /** Primary slicing strategy mapped honestly from `fractureType`. */
  readonly defaultPattern: ResolvedFracturePattern;
  /** Piece count density multiplier for CPU slicing. */
  readonly pieceCountMultiplier: number;
  /** Hard per-fracture piece upper cap. */
  readonly maxPiecesCap: number;
  /** Derived GPU in-place shard count per detached facade panel in `[0, 16]`. */
  readonly gpuShardsPerPanel: number;
  /** Fraction of detached panels kept as larger intact remnants in `[0, 1]`. */
  readonly intactRemnantRatio: number;
  /** Fracture micro-burst scatter velocity multiplier. */
  readonly shatterBurstScale: number;
  /** Quadratic aerodynamic drag multiplier relative to reference glass. */
  readonly dragScale: number;
  readonly linearDamping: number;
  readonly angularDamping: number;
  /** Unified absolute collision impulse threshold (engine kN·s = t·m/s) decoupling physical toughness from render opacity. */
  readonly impactBreakImpulse: number;
  /** Compatibility multiplier relative to solid/glass baselines. */
  readonly impactThresholdMultiplier: number;
  readonly allowSecondaryFracture: boolean;
  readonly loadBearing: boolean;
  /** Optional metric mass (kg) when `geometry.volumeM3` is supplied. */
  readonly massKg?: number | undefined;
  /** Optional quadratic drag factor `k` (1/m) when geometry metrics are supplied. */
  readonly aeroDragKPerMeter?: number | undefined;
}

export const GPU_DESTRUCTION_MATERIAL_MAX_SLOTS = 256;
export const GPU_DESTRUCTION_MATERIAL_FLOATS_PER_SLOT = 8;
export const GPU_DESTRUCTION_MATERIAL_BYTES_PER_SLOT = 32;
export const GPU_DESTRUCTION_MATERIAL_TABLE_BYTES =
  GPU_DESTRUCTION_MATERIAL_MAX_SLOTS * GPU_DESTRUCTION_MATERIAL_BYTES_PER_SLOT;

export const BUILTIN_DESTRUCTION_MATERIAL_IDS: readonly BuiltinDestructionMaterialId[] = Object.freeze([
  'glass',
  'temperedGlass',
  'laminatedGlass',
  'concrete',
  'reinforcedConcrete',
  'mortar',
  'asphalt',
  'metal',
  'steel',
  'stainlessSteel',
  'aluminum',
  'copper',
  'masonry',
  'brick',
  'aeratedBlock',
  'stone',
  'ceramicTile',
  'wood',
  'plywood',
  'gypsum',
  'plastic',
  'insulation',
]);

const BUILTIN_ID_SET = new Set<string>(BUILTIN_DESTRUCTION_MATERIAL_IDS);
const VALID_FRACTURE_TYPES = new Set<DestructionFractureType>(['radial', 'chunk', 'splinter', 'sheet']);
const MATERIAL_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

interface BuiltinMaterialSeed {
  readonly id: BuiltinDestructionMaterialId;
  readonly label: string;
  readonly properties: DestructionMaterialProperties;
  readonly fallbackInteriorRgba: readonly [number, number, number, number];
}

const BUILTIN_SEEDS: readonly BuiltinMaterialSeed[] = [
  {
    id: 'glass',
    label: '普通玻璃 (Glass)',
    properties: {
      density: 2500,
      strength: 5.0,
      brittleness: 0.9,
      restitution: 0.34,
      friction: 0.45,
      fractureType: 'radial',
    },
    fallbackInteriorRgba: [0.58, 0.78, 0.92, 0.48],
  },
  {
    id: 'temperedGlass',
    label: '钢化玻璃 (Tempered Glass)',
    properties: {
      density: 2500,
      strength: 9.0,
      brittleness: 0.98,
      restitution: 0.38,
      friction: 0.42,
      fractureType: 'radial',
    },
    fallbackInteriorRgba: [0.64, 0.84, 0.96, 0.52],
  },
  {
    id: 'laminatedGlass',
    label: '夹胶安全玻璃 (Laminated Glass)',
    properties: {
      density: 2450,
      strength: 14.0,
      brittleness: 0.32,
      restitution: 0.22,
      friction: 0.58,
      fractureType: 'sheet',
    },
    fallbackInteriorRgba: [0.52, 0.72, 0.86, 0.56],
  },
  {
    id: 'concrete',
    label: '素混凝土 (Concrete)',
    properties: {
      density: 2400,
      strength: 38.0,
      brittleness: 0.68,
      restitution: 0.14,
      friction: 0.82,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.48, 0.49, 0.51, 1.0],
  },
  {
    id: 'reinforcedConcrete',
    label: '钢筋混凝土 (Reinforced Concrete)',
    properties: {
      density: 2500,
      strength: 95.0,
      brittleness: 0.42,
      restitution: 0.12,
      friction: 0.85,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.44, 0.45, 0.48, 1.0],
  },
  {
    id: 'mortar',
    label: '水泥砂浆 / 抹灰 (Mortar)',
    properties: {
      density: 2000,
      strength: 12.0,
      brittleness: 0.84,
      restitution: 0.12,
      friction: 0.8,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.58, 0.57, 0.54, 1.0],
  },
  {
    id: 'asphalt',
    label: '沥青混凝土 (Asphalt)',
    properties: {
      density: 2350,
      strength: 16.0,
      brittleness: 0.45,
      restitution: 0.08,
      friction: 0.88,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.18, 0.19, 0.21, 1.0],
  },
  {
    id: 'metal',
    label: '通用建筑金属 (Metal)',
    properties: {
      density: 7850,
      strength: 150.0,
      brittleness: 0.12,
      restitution: 0.46,
      friction: 0.42,
      fractureType: 'sheet',
    },
    fallbackInteriorRgba: [0.72, 0.76, 0.81, 1.0],
  },
  {
    id: 'steel',
    label: '结构碳钢 (Structural Steel)',
    properties: {
      density: 7850,
      strength: 220.0,
      brittleness: 0.08,
      restitution: 0.48,
      friction: 0.4,
      fractureType: 'sheet',
    },
    fallbackInteriorRgba: [0.56, 0.6, 0.65, 1.0],
  },
  {
    id: 'stainlessSteel',
    label: '不锈钢 (Stainless Steel)',
    properties: {
      density: 7930,
      strength: 260.0,
      brittleness: 0.06,
      restitution: 0.5,
      friction: 0.34,
      fractureType: 'sheet',
    },
    fallbackInteriorRgba: [0.78, 0.81, 0.85, 1.0],
  },
  {
    id: 'aluminum',
    label: '铝合金 / 铝单板 (Aluminum)',
    properties: {
      density: 2700,
      strength: 34.0,
      brittleness: 0.18,
      restitution: 0.42,
      friction: 0.44,
      fractureType: 'sheet',
    },
    fallbackInteriorRgba: [0.76, 0.79, 0.83, 1.0],
  },
  {
    id: 'copper',
    label: '铜 / 黄铜板 (Copper)',
    properties: {
      density: 8960,
      strength: 110.0,
      brittleness: 0.09,
      restitution: 0.36,
      friction: 0.46,
      fractureType: 'sheet',
    },
    fallbackInteriorRgba: [0.78, 0.46, 0.28, 1.0],
  },
  {
    id: 'masonry',
    label: '砌体墙 (Masonry)',
    properties: {
      density: 1950,
      strength: 18.0,
      brittleness: 0.8,
      restitution: 0.18,
      friction: 0.78,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.64, 0.6, 0.54, 1.0],
  },
  {
    id: 'brick',
    label: '烧结红砖 (Brick)',
    properties: {
      density: 1850,
      strength: 18.0,
      brittleness: 0.82,
      restitution: 0.18,
      friction: 0.78,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.66, 0.33, 0.24, 1.0],
  },
  {
    id: 'aeratedBlock',
    label: '加气混凝土砌块 (ALC Block)',
    properties: {
      density: 650,
      strength: 7.5,
      brittleness: 0.86,
      restitution: 0.1,
      friction: 0.76,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.76, 0.75, 0.72, 1.0],
  },
  {
    id: 'stone',
    label: '花岗岩 / 大理石石材 (Stone)',
    properties: {
      density: 2680,
      strength: 30.0,
      brittleness: 0.84,
      restitution: 0.2,
      friction: 0.74,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.67, 0.65, 0.62, 1.0],
  },
  {
    id: 'ceramicTile',
    label: '瓷砖 / 陶土板 (Ceramic Tile)',
    properties: {
      density: 2200,
      strength: 11.0,
      brittleness: 0.92,
      restitution: 0.26,
      friction: 0.58,
      fractureType: 'radial',
    },
    fallbackInteriorRgba: [0.74, 0.62, 0.54, 1.0],
  },
  {
    id: 'wood',
    label: '实木 / 结构木 (Wood)',
    properties: {
      density: 650,
      strength: 18.0,
      brittleness: 0.36,
      restitution: 0.28,
      friction: 0.62,
      fractureType: 'splinter',
    },
    fallbackInteriorRgba: [0.62, 0.46, 0.3, 1.0],
  },
  {
    id: 'plywood',
    label: '胶合板 / 密度板 (Plywood)',
    properties: {
      density: 550,
      strength: 10.0,
      brittleness: 0.5,
      restitution: 0.24,
      friction: 0.58,
      fractureType: 'splinter',
    },
    fallbackInteriorRgba: [0.68, 0.54, 0.37, 1.0],
  },
  {
    id: 'gypsum',
    label: '石膏板 (Gypsum Board)',
    properties: {
      density: 850,
      strength: 4.5,
      brittleness: 0.88,
      restitution: 0.08,
      friction: 0.72,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.85, 0.84, 0.81, 1.0],
  },
  {
    id: 'plastic',
    label: '工程塑料 / PVC / 亚克力 (Plastic)',
    properties: {
      density: 1200,
      strength: 12.0,
      brittleness: 0.52,
      restitution: 0.44,
      friction: 0.38,
      fractureType: 'radial',
    },
    fallbackInteriorRgba: [0.75, 0.78, 0.82, 0.92],
  },
  {
    id: 'insulation',
    label: '外墙保温板 (Insulation XPS/Rockwool)',
    properties: {
      density: 120,
      strength: 2.2,
      brittleness: 0.74,
      restitution: 0.06,
      friction: 0.68,
      fractureType: 'chunk',
    },
    fallbackInteriorRgba: [0.82, 0.76, 0.58, 1.0],
  },
];

function _freezeSnapshot(
  id: DestructionMaterialId,
  label: string,
  builtin: boolean,
  revision: number,
  slot: number,
  properties: DestructionMaterialProperties,
  overrides: DestructionMaterialOverrides,
  fallbackInteriorRgba: readonly [number, number, number, number]
): DestructionMaterialSnapshot {
  return Object.freeze({
    id,
    domain: 'rigidBody',
    label,
    builtin,
    revision,
    slot,
    properties: Object.freeze({ ...properties }),
    overrides: Object.freeze({ ...overrides }),
    fallbackInteriorRgba: Object.freeze([
      fallbackInteriorRgba[0],
      fallbackInteriorRgba[1],
      fallbackInteriorRgba[2],
      fallbackInteriorRgba[3],
    ] as const),
  });
}

const _builtinMap: Record<string, DestructionMaterialSnapshot> = {};
for (let i = 0; i < BUILTIN_SEEDS.length; i++) {
  const seed = BUILTIN_SEEDS[i]!;
  _builtinMap[seed.id] = _freezeSnapshot(
    seed.id,
    seed.label,
    true,
    1,
    i,
    seed.properties,
    {},
    seed.fallbackInteriorRgba
  );
}

/** Frozen dictionary of all 22 built-in BIM & architectural physical destruction materials. */
export const BUILTIN_DESTRUCTION_MATERIALS: Readonly<
  Record<BuiltinDestructionMaterialId, DestructionMaterialSnapshot>
> = Object.freeze(_builtinMap as Record<BuiltinDestructionMaterialId, DestructionMaterialSnapshot>);

export function isBuiltinDestructionMaterialId(value: unknown): value is BuiltinDestructionMaterialId {
  return typeof value === 'string' && BUILTIN_ID_SET.has(value);
}

export function isValidDestructionMaterialId(value: unknown): value is DestructionMaterialId {
  return typeof value === 'string' && value !== 'auto' && MATERIAL_ID_PATTERN.test(value);
}

export function isValidDestructionMaterialSelector(value: unknown): value is DestructionMaterialSelector {
  return value === 'auto' || isValidDestructionMaterialId(value);
}

export function fractureTypeToCode(type: DestructionFractureType): number {
  if (type === 'radial') {
    return 0;
  }
  if (type === 'chunk') {
    return 1;
  }
  if (type === 'splinter') {
    return 2;
  }
  return 3; // sheet
}

export function fractureTypeToPattern(type: DestructionFractureType): ResolvedFracturePattern {
  if (type === 'radial') {
    return 'radialGlass';
  }
  if (type === 'splinter') {
    return 'woodSplinter';
  }
  // Both 'chunk' and 'sheet' honestly map to voronoiSolid (sheet reduces target piece density & caps shards).
  return 'voronoiSolid';
}

/**
 * Derive solver-ready physical quantities deterministically from the 6 universal material parameters.
 * Strictly converts SI `density` (kg/m³) into internal metric tons/m³ (`* 0.001`) so mass, Rapier impulses,
 * and aerodynamic drag stay calibrated with `world.rs` (`0.001225 t/m³` air density) and `fracturePhysics.wgsl`.
 */
export function deriveDestructionPhysics(
  material: Pick<DestructionMaterialSnapshot, 'properties' | 'overrides'>,
  geometry?: DestructionGeometryMetrics,
  env?: DestructionEnvironmentMetrics
): DerivedDestructionPhysics {
  const p = material.properties;
  const ov = material.overrides;

  const densityTons = p.density * 0.001;
  // Wind detachment bond factor anchored strictly at glass = 5.0 kPa -> 1.0x for meteorological continuity.
  const windBondFactor = Math.max(0.15, p.strength / 5.0);
  const fluidRho = env?.fluidDensityKgPerM3 ?? 1.225;
  const criticalWindSpeedMps = Number(
    Math.sqrt((2 * p.strength * 1000) / Math.max(fluidRho * 1.7, 0.1)).toFixed(1)
  );
  const defaultPattern = fractureTypeToPattern(p.fractureType);

  let pieceCountMultiplier: number;
  let derivedMaxPieces: number;
  let derivedGpuShards: number;
  let intactRemnantRatio: number;
  if (p.fractureType === 'sheet') {
    pieceCountMultiplier = Number((0.18 + p.brittleness * 0.85).toFixed(3));
    derivedMaxPieces = Math.max(4, Math.min(32, Math.round(6 + p.brittleness * 24)));
    derivedGpuShards = p.brittleness < 0.22 ? 0 : Math.max(2, Math.round(1 + p.brittleness * 6));
    intactRemnantRatio = Number(Math.max(0.05, Math.min(0.85, 0.72 - p.brittleness * 0.75)).toFixed(2));
  } else if (p.fractureType === 'splinter') {
    pieceCountMultiplier = Number((0.52 + p.brittleness * 0.72).toFixed(3));
    derivedMaxPieces = Math.max(12, Math.min(80, Math.round(28 + p.brittleness * 52)));
    derivedGpuShards = Math.max(2, Math.min(10, Math.round(2 + p.brittleness * 7)));
    intactRemnantRatio = Number(Math.max(0.04, 0.24 - p.brittleness * 0.2).toFixed(2));
  } else if (p.fractureType === 'radial') {
    pieceCountMultiplier = Number((0.45 + p.brittleness * 0.62).toFixed(3));
    derivedMaxPieces = Math.max(16, Math.min(128, Math.round(32 + p.brittleness * 96)));
    derivedGpuShards = Math.max(3, Math.min(14, Math.round(2 + p.brittleness * 10)));
    intactRemnantRatio = Number(Math.max(0.0, 0.28 - p.brittleness * 0.26).toFixed(2));
  } else {
    // chunk
    pieceCountMultiplier = Number((0.45 + p.brittleness * 0.78).toFixed(3));
    derivedMaxPieces = Math.max(12, Math.min(128, Math.round(24 + p.brittleness * 104)));
    derivedGpuShards = Math.max(2, Math.min(10, Math.round(2 + p.brittleness * 7)));
    intactRemnantRatio = Number(Math.max(0.02, 0.24 - p.brittleness * 0.2).toFixed(2));
  }

  const maxPiecesCap = ov.maxPieces ?? derivedMaxPieces;
  const gpuShardsPerPanel = ov.gpuShardsPerPanel ?? derivedGpuShards;

  // Higher brittleness + stored elastic stress (strength) produces sharper shatter scatter on break.
  const shatterBurstScale = Number(
    Math.min(
      2.6,
      Math.max(
        0.25,
        (0.35 + 1.05 * p.brittleness * p.brittleness) * (0.72 + 0.34 * Math.log1p(p.strength / 5))
      )
    ).toFixed(3)
  );

  // Thin radial/sheet shards & low-density materials experience higher aerodynamic drag; heavy dense blocks shed less speed.
  const shapeDragFactor =
    p.fractureType === 'radial' || p.fractureType === 'sheet'
      ? 1.15
      : p.fractureType === 'splinter'
        ? 1.05
        : 0.78;
  const densityDragFactor = Math.pow(2400 / Math.max(p.density, 100), 0.38);
  const dragScale = Number(
    Math.min(4.0, Math.max(0.2, (ov.dragScale ?? 1.0) * shapeDragFactor * densityDragFactor)).toFixed(3)
  );

  const linearDamping = Number(
    Math.min(
      0.12,
      Math.max(0.004, 0.009 * densityDragFactor * (p.fractureType === 'chunk' ? 0.88 : 1.12))
    ).toFixed(4)
  );
  const angularDamping = Number(
    Math.min(0.18, Math.max(0.012, 0.026 * (0.75 + 0.25 * densityDragFactor))).toFixed(4)
  );

  // Unified absolute impact impulse threshold in engine units (t·m/s = kN·s), decoupled from render opacity:
  // glass (5 kPa, 0.90) -> ~3.2; temperedGlass (9, 0.98) -> ~4.4; laminatedGlass (14, 0.32) -> ~21.7;
  // concrete (38, 0.68) -> ~12.0; reinforcedConcrete (95, 0.42) -> ~42.5; metal (150, 0.12) -> ~102;
  // gypsum (4.5, 0.88) -> ~2.9; masonry (18, 0.80) -> ~7.5; wood (18, 0.36) -> ~10.8.
  const ductilityResist = Math.pow(1.0 / Math.max(0.12, 0.14 + 0.86 * p.brittleness), 1.15);
  const strengthCurve = Math.pow(p.strength / 5.0, 0.72);
  const sheetBonus = p.fractureType === 'sheet' ? 1.55 : 1.0;
  const impactBreakImpulse = Number(
    Math.min(240, Math.max(1.2, 2.95 * strengthCurve * ductilityResist * sheetBonus)).toFixed(2)
  );
  const impactThresholdMultiplier = Number(
    Math.min(25, Math.max(0.25, impactBreakImpulse / (p.fractureType === 'radial' ? 3.2 : 12.0))).toFixed(3)
  );

  const allowSecondaryFracture =
    ov.allowSecondaryFracture ?? (p.brittleness >= 0.34 && p.fractureType !== 'sheet');
  const loadBearing = ov.loadBearing ?? (p.strength >= 15.0 && p.fractureType !== 'radial');

  let massKg: number | undefined;
  let aeroDragKPerMeter: number | undefined;
  if (geometry?.volumeM3 !== undefined && Number.isFinite(geometry.volumeM3) && geometry.volumeM3 > 0) {
    const massTons = Math.max(0.05, geometry.volumeM3 * densityTons);
    massKg = Number((massTons * 1000).toFixed(2));
    if (
      geometry.projectedAreaM2 !== undefined &&
      Number.isFinite(geometry.projectedAreaM2) &&
      geometry.projectedAreaM2 > 0
    ) {
      const kRaw = (0.0018 * geometry.projectedAreaM2 * dragScale) / massTons;
      aeroDragKPerMeter = Number(Math.min(0.032, Math.max(0.0004, kRaw)).toFixed(5));
    }
  }

  return Object.freeze({
    densityTons,
    windBondFactor,
    criticalWindSpeedMps,
    defaultPattern,
    pieceCountMultiplier,
    maxPiecesCap,
    gpuShardsPerPanel,
    intactRemnantRatio,
    shatterBurstScale,
    dragScale,
    linearDamping,
    angularDamping,
    impactBreakImpulse,
    impactThresholdMultiplier,
    allowSecondaryFracture,
    loadBearing,
    ...(massKg === undefined ? {} : { massKg }),
    ...(aeroDragKPerMeter === undefined ? {} : { aeroDragKPerMeter }),
  });
}

/** Build the compact inline slice material payload transferred from Scene Worker to Resource Worker. */
export function buildResolvedSliceMaterialParams(
  snapshot: DestructionMaterialSnapshot,
  parentMassTons?: number
): ResolvedSliceMaterialParams {
  const derived = deriveDestructionPhysics(snapshot);
  return Object.freeze({
    id: snapshot.id,
    slot: snapshot.slot,
    densityTons: derived.densityTons,
    strengthKpa: snapshot.properties.strength,
    brittleness: snapshot.properties.brittleness,
    restitution: snapshot.properties.restitution,
    friction: snapshot.properties.friction,
    fractureType: snapshot.properties.fractureType,
    defaultPattern: derived.defaultPattern,
    pieceCountMultiplier: derived.pieceCountMultiplier,
    maxPiecesCap: derived.maxPiecesCap,
    shatterBurstScale: derived.shatterBurstScale,
    linearDamping: derived.linearDamping,
    angularDamping: derived.angularDamping,
    dragScale: derived.dragScale,
    impactBreakImpulse: derived.impactBreakImpulse,
    allowSecondaryFracture: derived.allowSecondaryFracture,
    loadBearing: derived.loadBearing,
    ...(parentMassTons !== undefined && Number.isFinite(parentMassTons) && parentMassTons > 0
      ? { parentMassTons }
      : {}),
    fallbackInteriorRgba: snapshot.fallbackInteriorRgba,
  });
}

/**
 * Pack one material snapshot into 8 f32 words (2 x vec4f = 32B) for the GPU MaterialTable storage buffer:
 * - m0 = vec4f(densityTons, windBondFactor, brittleness, fractureTypeCode)
 * - m1 = vec4f(restitution, friction, dragScale, shatterBurstScale)
 */
export function packGpuDestructionMaterialSlot(
  snapshot: DestructionMaterialSnapshot,
  target: Float32Array,
  slotOverride?: number
): void {
  const slot = slotOverride ?? snapshot.slot;
  if (slot < 0 || slot >= GPU_DESTRUCTION_MATERIAL_MAX_SLOTS) {
    return;
  }
  const derived = deriveDestructionPhysics(snapshot);
  const off = slot * GPU_DESTRUCTION_MATERIAL_FLOATS_PER_SLOT;
  target[off] = derived.densityTons;
  target[off + 1] = derived.windBondFactor;
  target[off + 2] = snapshot.properties.brittleness;
  target[off + 3] = fractureTypeToCode(snapshot.properties.fractureType);
  target[off + 4] = snapshot.properties.restitution;
  target[off + 5] = snapshot.properties.friction;
  target[off + 6] = derived.dragScale;
  target[off + 7] = derived.shatterBurstScale;
}

// --- Ingress Validators ---

const DEF_FIELDS = new Set([
  'id',
  'domain',
  'label',
  'properties',
  'overrides',
  'fallbackInteriorRgba',
]);
const PATCH_FIELDS = new Set(['label', 'properties', 'overrides', 'fallbackInteriorRgba']);
const PROP_FIELDS = new Set([
  'density',
  'strength',
  'brittleness',
  'restitution',
  'friction',
  'fractureType',
]);
const OVERRIDE_FIELDS = new Set([
  'gpuShardsPerPanel',
  'maxPieces',
  'dragScale',
  'allowSecondaryFracture',
  'loadBearing',
]);
const BINDING_FIELDS = new Set(['target', 'materialId']);
const PROFILE_FIELDS = new Set(['version', 'materials', 'bindings']);

function _readNum(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${label} must be a finite number in [${min}, ${max}].`);
  }
  return value;
}

function _readInt(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} must be an integer in [${min}, ${max}].`);
  }
  return value;
}

function _readRgba(value: unknown, label: string): readonly [number, number, number, number] {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new TypeError(`${label} must be a 4-element RGBA tuple.`);
  }
  const out: number[] = [];
  for (let i = 0; i < 4; i++) {
    const v = value[i];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new RangeError(`${label}[${i}] must be a non-negative finite number.`);
    }
    out.push(i === 3 ? Math.min(1, v) : v);
  }
  return Object.freeze([out[0]!, out[1]!, out[2]!, out[3]!] as const);
}

function _readPartialProperties(value: unknown): Partial<DestructionMaterialProperties> {
  const raw = captureResourceFields(value, PROP_FIELDS, 'destruction material properties');
  const out: {
    density?: number;
    strength?: number;
    brittleness?: number;
    restitution?: number;
    friction?: number;
    fractureType?: DestructionFractureType;
  } = {};
  if (raw.density !== undefined) {
    out.density = _readNum(raw.density, 50, 22000, 'properties.density');
  }
  if (raw.strength !== undefined) {
    out.strength = _readNum(raw.strength, 0.5, 5000, 'properties.strength');
  }
  if (raw.brittleness !== undefined) {
    out.brittleness = _readNum(raw.brittleness, 0, 1, 'properties.brittleness');
  }
  if (raw.restitution !== undefined) {
    out.restitution = _readNum(raw.restitution, 0, 0.95, 'properties.restitution');
  }
  if (raw.friction !== undefined) {
    out.friction = _readNum(raw.friction, 0, 2.0, 'properties.friction');
  }
  if (raw.fractureType !== undefined) {
    if (
      typeof raw.fractureType !== 'string' ||
      !VALID_FRACTURE_TYPES.has(raw.fractureType as DestructionFractureType)
    ) {
      throw new TypeError(
        `Unsupported properties.fractureType: ${String(raw.fractureType)}. Expected 'radial', 'chunk', 'splinter', or 'sheet'.`
      );
    }
    out.fractureType = raw.fractureType as DestructionFractureType;
  }
  return out;
}

function _readOverrides(value: unknown): DestructionMaterialOverrides {
  const raw = captureResourceFields(value, OVERRIDE_FIELDS, 'destruction material overrides');
  const out: {
    gpuShardsPerPanel?: number;
    maxPieces?: number;
    dragScale?: number;
    allowSecondaryFracture?: boolean;
    loadBearing?: boolean;
  } = {};
  if (raw.gpuShardsPerPanel !== undefined) {
    out.gpuShardsPerPanel = _readInt(raw.gpuShardsPerPanel, 0, 16, 'overrides.gpuShardsPerPanel');
  }
  if (raw.maxPieces !== undefined) {
    out.maxPieces = _readInt(raw.maxPieces, 2, 256, 'overrides.maxPieces');
  }
  if (raw.dragScale !== undefined) {
    out.dragScale = _readNum(raw.dragScale, 0.1, 4.0, 'overrides.dragScale');
  }
  if (raw.allowSecondaryFracture !== undefined) {
    if (typeof raw.allowSecondaryFracture !== 'boolean') {
      throw new TypeError('overrides.allowSecondaryFracture must be a boolean.');
    }
    out.allowSecondaryFracture = raw.allowSecondaryFracture;
  }
  if (raw.loadBearing !== undefined) {
    if (typeof raw.loadBearing !== 'boolean') {
      throw new TypeError('overrides.loadBearing must be a boolean.');
    }
    out.loadBearing = raw.loadBearing;
  }
  return Object.freeze(out);
}

export function readDestructionMaterialProperties(value: unknown): DestructionMaterialProperties {
  const partial = _readPartialProperties(value);
  if (
    partial.density === undefined ||
    partial.strength === undefined ||
    partial.brittleness === undefined ||
    partial.restitution === undefined ||
    partial.friction === undefined ||
    partial.fractureType === undefined
  ) {
    throw new TypeError(
      'Rigid-body material properties must specify all 6 fields: density, strength, brittleness, restitution, friction, fractureType.'
    );
  }
  return Object.freeze({
    density: partial.density,
    strength: partial.strength,
    brittleness: partial.brittleness,
    restitution: partial.restitution,
    friction: partial.friction,
    fractureType: partial.fractureType,
  });
}

export function readDestructionMaterialDefinition(value: unknown): DestructionMaterialDefinition {
  const raw = captureResourceFields(value, DEF_FIELDS, 'destruction material definition');
  if (raw.domain !== undefined && raw.domain !== 'rigidBody') {
    throw new TypeError(
      `Invalid rigid-body material domain '${String(raw.domain)}'. Expected 'rigidBody'.`
    );
  }
  if (!isValidDestructionMaterialId(raw.id)) {
    throw new TypeError(
      `Invalid material id: ${String(raw.id)}. Expected 1..64 alphanumeric/underscore/hyphen characters starting with a letter, and not 'auto'.`
    );
  }
  let label: string | undefined;
  if (raw.label !== undefined) {
    if (typeof raw.label !== 'string' || raw.label.trim().length === 0 || raw.label.length > 96) {
      throw new TypeError('definition.label must be a non-empty string up to 96 characters.');
    }
    label = raw.label.trim();
  }
  const properties = readDestructionMaterialProperties(raw.properties);
  return Object.freeze({
    id: raw.id,
    domain: 'rigidBody',
    ...(label === undefined ? {} : { label }),
    properties,
    ...(raw.overrides === undefined ? {} : { overrides: _readOverrides(raw.overrides) }),
    ...(raw.fallbackInteriorRgba === undefined
      ? {}
      : { fallbackInteriorRgba: _readRgba(raw.fallbackInteriorRgba, 'definition.fallbackInteriorRgba') }),
  });
}

export function readDestructionMaterialPatch(value: unknown): DestructionMaterialPatch {
  const raw = captureResourceFields(value, PATCH_FIELDS, 'destruction material patch');
  let label: string | undefined;
  if (raw.label !== undefined) {
    if (typeof raw.label !== 'string' || raw.label.trim().length === 0 || raw.label.length > 96) {
      throw new TypeError('patch.label must be a non-empty string up to 96 characters.');
    }
    label = raw.label.trim();
  }
  return Object.freeze({
    ...(label === undefined ? {} : { label }),
    ...(raw.properties === undefined ? {} : { properties: _readPartialProperties(raw.properties) }),
    ...(raw.overrides === undefined ? {} : { overrides: _readOverrides(raw.overrides) }),
    ...(raw.fallbackInteriorRgba === undefined
      ? {}
      : { fallbackInteriorRgba: _readRgba(raw.fallbackInteriorRgba, 'patch.fallbackInteriorRgba') }),
  });
}

function _parseFeatureId(value: unknown): number | bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeError('binding target.featureId must be non-negative.');
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('binding target.featureId must be a non-negative safe integer.');
    }
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const big = BigInt(value);
    return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
  }
  throw new TypeError('binding target.featureId must be a non-negative integer, bigint, or decimal string.');
}

export function readDestructionMaterialBindingTarget(value: unknown): DestructionMaterialBindingTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('binding.target must be an object.');
  }
  const t = value as Record<string, unknown>;
  if (t.kind === 'model') {
    return Object.freeze({ kind: 'model', modelId: _readInt(t.modelId, 1, 0x7fffffff, 'target.modelId') });
  }
  if (t.kind === 'component') {
    return Object.freeze({
      kind: 'component',
      modelId: _readInt(t.modelId, 1, 0x7fffffff, 'target.modelId'),
      component: _readInt(t.component, 0, 0x7fffffff, 'target.component'),
    });
  }
  if (t.kind === 'feature') {
    return Object.freeze({
      kind: 'feature',
      modelId: _readInt(t.modelId, 1, 0x7fffffff, 'target.modelId'),
      featureId: _parseFeatureId(t.featureId),
    });
  }
  if (t.kind === 'materialClass') {
    if (t.materialClass !== 'translucent' && t.materialClass !== 'opaque') {
      throw new TypeError(`Unsupported target.materialClass: ${String(t.materialClass)}.`);
    }
    const modelId =
      t.modelId === undefined ? undefined : _readInt(t.modelId, 1, 0x7fffffff, 'target.modelId');
    return Object.freeze({
      kind: 'materialClass',
      materialClass: t.materialClass,
      ...(modelId === undefined ? {} : { modelId }),
    });
  }
  throw new TypeError(`Unsupported binding target.kind: ${String(t.kind)}.`);
}

export function readDestructionMaterialBindingRule(value: unknown): DestructionMaterialBindingRule {
  const raw = captureResourceFields(value, BINDING_FIELDS, 'destruction material binding rule');
  if (!isValidDestructionMaterialId(raw.materialId)) {
    throw new TypeError(`Invalid binding materialId: ${String(raw.materialId)}.`);
  }
  const target = readDestructionMaterialBindingTarget(raw.target);
  return Object.freeze({ target, materialId: raw.materialId });
}

export function serializeDestructionMaterialBinding(
  rule: DestructionMaterialBindingRule
): SerializedDestructionMaterialBindingRule {
  const t = rule.target;
  if (t.kind === 'feature') {
    return Object.freeze({
      target: Object.freeze({
        kind: 'feature',
        modelId: t.modelId,
        featureId: t.featureId.toString(),
      }),
      materialId: rule.materialId,
    });
  }
  return Object.freeze({ target: t, materialId: rule.materialId });
}

export function readDestructionMaterialProfile(value: unknown): DestructionMaterialProfileJson {
  const raw = captureResourceFields(value, PROFILE_FIELDS, 'destruction material profile');
  if (raw.version !== 1) {
    throw new TypeError(
      `Unsupported destruction material profile version: ${String(raw.version)}. Expected 1.`
    );
  }
  if (!Array.isArray(raw.materials)) {
    throw new TypeError('profile.materials must be an array.');
  }
  if (!Array.isArray(raw.bindings)) {
    throw new TypeError('profile.bindings must be an array.');
  }
  const materials = raw.materials.map((entry) => readDestructionMaterialDefinition(entry));
  const bindings = raw.bindings.map((entry) =>
    serializeDestructionMaterialBinding(readDestructionMaterialBindingRule(entry))
  );
  return Object.freeze({
    version: 1,
    materials: Object.freeze(materials),
    bindings: Object.freeze(bindings),
  });
}

const SYNC_FIELDS = new Set(['revision', 'materials', 'bindings']);

export function readDestructionMaterialSyncPayload(value: unknown): DestructionMaterialSyncPayload {
  const raw = captureResourceFields(value, SYNC_FIELDS, 'destruction material sync payload');
  const revision = _readInt(raw.revision, 1, 0x7fffffff, 'sync.revision');
  if (!Array.isArray(raw.materials)) {
    throw new TypeError('sync.materials must be an array.');
  }
  if (!Array.isArray(raw.bindings)) {
    throw new TypeError('sync.bindings must be an array.');
  }
  const materials: DestructionMaterialSnapshot[] = [];
  for (let i = 0; i < raw.materials.length; i++) {
    const entry = raw.materials[i];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new TypeError(`sync.materials[${i}] must be an object.`);
    }
    const m = entry as Record<string, unknown>;
    if (!isValidDestructionMaterialId(m.id)) {
      throw new TypeError(`Invalid sync.materials[${i}].id: ${String(m.id)}.`);
    }
    if (m.domain !== undefined && m.domain !== 'rigidBody') {
      throw new TypeError(`Unsupported sync.materials[${i}].domain: ${String(m.domain)}.`);
    }
    const label = typeof m.label === 'string' && m.label.length > 0 ? m.label : m.id;
    const builtin = Boolean(m.builtin);
    const matRev = _readInt(m.revision, 1, 0x7fffffff, `sync.materials[${i}].revision`);
    const slot = _readInt(m.slot, 0, GPU_DESTRUCTION_MATERIAL_MAX_SLOTS - 1, `sync.materials[${i}].slot`);
    const partialProps = _readPartialProperties(m.properties);
    if (
      partialProps.density === undefined ||
      partialProps.strength === undefined ||
      partialProps.brittleness === undefined ||
      partialProps.restitution === undefined ||
      partialProps.friction === undefined ||
      partialProps.fractureType === undefined
    ) {
      throw new TypeError(`sync.materials[${i}].properties is incomplete.`);
    }
    const overrides = m.overrides === undefined ? {} : _readOverrides(m.overrides);
    const rgba = _readRgba(m.fallbackInteriorRgba, `sync.materials[${i}].fallbackInteriorRgba`);
    materials.push(
      _freezeSnapshot(
        m.id,
        label,
        builtin,
        matRev,
        slot,
        {
          density: partialProps.density,
          strength: partialProps.strength,
          brittleness: partialProps.brittleness,
          restitution: partialProps.restitution,
          friction: partialProps.friction,
          fractureType: partialProps.fractureType,
        },
        overrides,
        rgba
      )
    );
  }
  const bindings = raw.bindings.map((entry) =>
    serializeDestructionMaterialBinding(readDestructionMaterialBindingRule(entry))
  );
  return Object.freeze({
    revision,
    materials: Object.freeze(materials),
    bindings: Object.freeze(bindings),
  });
}

export function readResolvedSliceMaterialParams(value: unknown): ResolvedSliceMaterialParams {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('ResolvedSliceMaterialParams must be a plain object.');
  }
  const raw = value as Record<string, unknown>;
  if (!isValidDestructionMaterialId(raw.id)) {
    throw new TypeError(`Invalid resolvedMaterial.id: ${String(raw.id)}.`);
  }
  const fractureType = raw.fractureType as DestructionFractureType;
  if (!VALID_FRACTURE_TYPES.has(fractureType)) {
    throw new TypeError(`Invalid resolvedMaterial.fractureType: ${String(raw.fractureType)}.`);
  }
  const defaultPattern = raw.defaultPattern as ResolvedFracturePattern;
  if (
    defaultPattern !== 'radialGlass' &&
    defaultPattern !== 'voronoiSolid' &&
    defaultPattern !== 'woodSplinter' &&
    defaultPattern !== 'clusterSplit'
  ) {
    throw new TypeError(`Invalid resolvedMaterial.defaultPattern: ${String(raw.defaultPattern)}.`);
  }
  const parentMassTons =
    raw.parentMassTons === undefined
      ? undefined
      : _readNum(raw.parentMassTons, 0.001, 100000, 'resolvedMaterial.parentMassTons');
  return Object.freeze({
    id: raw.id,
    slot: _readInt(raw.slot, 0, GPU_DESTRUCTION_MATERIAL_MAX_SLOTS - 1, 'resolvedMaterial.slot'),
    densityTons: _readNum(raw.densityTons, 0.05, 22, 'resolvedMaterial.densityTons'),
    strengthKpa: _readNum(raw.strengthKpa, 0.5, 5000, 'resolvedMaterial.strengthKpa'),
    brittleness: _readNum(raw.brittleness, 0, 1, 'resolvedMaterial.brittleness'),
    restitution: _readNum(raw.restitution, 0, 0.95, 'resolvedMaterial.restitution'),
    friction: _readNum(raw.friction, 0, 2, 'resolvedMaterial.friction'),
    fractureType,
    defaultPattern,
    pieceCountMultiplier: _readNum(
      raw.pieceCountMultiplier,
      0.05,
      4,
      'resolvedMaterial.pieceCountMultiplier'
    ),
    maxPiecesCap: _readInt(raw.maxPiecesCap, 2, 256, 'resolvedMaterial.maxPiecesCap'),
    shatterBurstScale: _readNum(raw.shatterBurstScale, 0, 5, 'resolvedMaterial.shatterBurstScale'),
    linearDamping: _readNum(raw.linearDamping, 0, 2, 'resolvedMaterial.linearDamping'),
    angularDamping: _readNum(raw.angularDamping, 0, 4, 'resolvedMaterial.angularDamping'),
    dragScale: _readNum(raw.dragScale, 0.1, 8, 'resolvedMaterial.dragScale'),
    impactBreakImpulse: _readNum(raw.impactBreakImpulse, 0.1, 1000, 'resolvedMaterial.impactBreakImpulse'),
    allowSecondaryFracture: Boolean(raw.allowSecondaryFracture),
    loadBearing: Boolean(raw.loadBearing),
    ...(parentMassTons === undefined ? {} : { parentMassTons }),
    fallbackInteriorRgba: _readRgba(raw.fallbackInteriorRgba, 'resolvedMaterial.fallbackInteriorRgba'),
  });
}

// --- Authoritative Pure-Memory Store (Shared Across Main & Scene Worker) ---

export interface DestructionMaterialResolveContext {
  readonly explicitMaterial?: DestructionMaterialSelector | undefined;
  readonly modelId?: number | undefined;
  readonly component?: number | undefined;
  readonly featureId?: number | bigint | undefined;
  readonly translucent: boolean;
  readonly exteriorColor?: readonly [number, number, number, number] | undefined;
}

function _bindingKey(target: DestructionMaterialBindingTarget): string {
  if (target.kind === 'feature') {
    return `feature:${target.modelId}:${target.featureId.toString()}`;
  }
  if (target.kind === 'component') {
    return `component:${target.modelId}:${target.component}`;
  }
  if (target.kind === 'model') {
    return `model:${target.modelId}`;
  }
  return target.modelId === undefined
    ? `class:*:${target.materialClass}`
    : `class:${target.modelId}:${target.materialClass}`;
}

/**
 * Pure, zero-DOM, zero-GPU material registry + binding resolver shared identically between
 * the main-thread SDK handle and the Scene Worker runtime.
 * Protects GPU material slots against ABA reuse until active simulation sessions release retired slots.
 */
export class DestructionMaterialStore {
  private readonly _materials = new Map<DestructionMaterialId, DestructionMaterialSnapshot>();
  private readonly _bindings = new Map<string, DestructionMaterialBindingRule>();
  private readonly _slotOwners = new Array<DestructionMaterialId | undefined>(
    GPU_DESTRUCTION_MATERIAL_MAX_SLOTS
  ).fill(undefined);
  /** Slots removed while shards may still reference them on GPU; reclaimed only on `reclaimRetiredSlots()`. */
  private readonly _retiredSlots = new Set<number>();
  private _revision = 1;

  constructor() {
    this._seedBuiltins();
  }

  get revision(): number {
    return this._revision;
  }

  list(): readonly DestructionMaterialSnapshot[] {
    return Object.freeze(Array.from(this._materials.values()));
  }

  get(id: DestructionMaterialId): DestructionMaterialSnapshot | undefined {
    return this._materials.get(id);
  }

  has(id: DestructionMaterialId): boolean {
    return this._materials.has(id);
  }

  listBindings(): readonly DestructionMaterialBindingRule[] {
    return Object.freeze(Array.from(this._bindings.values()));
  }

  register(
    definition: DestructionMaterialDefinition,
    options?: { readonly overwrite?: boolean | undefined }
  ): DestructionMaterialSnapshot {
    const def = readDestructionMaterialDefinition(definition);
    const existing = this._materials.get(def.id);
    if (existing !== undefined) {
      if (existing.builtin) {
        throw new Error(`Cannot register over built-in material '${def.id}'; use update() instead.`);
      }
      if (!options?.overwrite) {
        throw new Error(`Material '${def.id}' is already registered (pass { overwrite: true } to replace).`);
      }
    }
    const slot = existing !== undefined ? existing.slot : this._allocateSlot(def.id);
    const rev = ++this._revision;
    const snap = _freezeSnapshot(
      def.id,
      def.label ?? def.id,
      false,
      rev,
      slot,
      def.properties,
      def.overrides ?? {},
      def.fallbackInteriorRgba ?? [0.55, 0.56, 0.58, 1.0]
    );
    this._materials.set(def.id, snap);
    this._slotOwners[slot] = def.id;
    return snap;
  }

  update(id: DestructionMaterialId, patchInput: DestructionMaterialPatch): DestructionMaterialSnapshot {
    if (!isValidDestructionMaterialId(id)) {
      throw new TypeError(`Invalid material id: ${String(id)}.`);
    }
    const existing = this._materials.get(id);
    if (existing === undefined) {
      throw new RangeError(`Destruction material '${id}' is not registered.`);
    }
    const patch = readDestructionMaterialPatch(patchInput);
    const rev = ++this._revision;
    const nextProps: DestructionMaterialProperties = {
      ...existing.properties,
      ...(patch.properties ?? {}),
    };
    const nextOverrides: DestructionMaterialOverrides = {
      ...existing.overrides,
      ...(patch.overrides ?? {}),
    };
    const snap = _freezeSnapshot(
      existing.id,
      patch.label ?? existing.label,
      existing.builtin,
      rev,
      existing.slot,
      nextProps,
      nextOverrides,
      patch.fallbackInteriorRgba ?? existing.fallbackInteriorRgba
    );
    this._materials.set(existing.id, snap);
    return snap;
  }

  remove(id: DestructionMaterialId, holdSlotAgainstAba = true): boolean {
    if (!isValidDestructionMaterialId(id)) {
      throw new TypeError(`Invalid material id: ${String(id)}.`);
    }
    const existing = this._materials.get(id);
    if (existing === undefined) {
      return false;
    }
    if (existing.builtin) {
      throw new Error(`Built-in destruction material '${id}' cannot be removed; use reset('${id}') instead.`);
    }
    this._materials.delete(id);
    // Atomically remove any binding rules pointing at the deleted material.
    for (const [key, rule] of this._bindings.entries()) {
      if (rule.materialId === id) {
        this._bindings.delete(key);
      }
    }
    if (holdSlotAgainstAba) {
      this._retiredSlots.add(existing.slot);
    } else {
      this._slotOwners[existing.slot] = undefined;
      this._retiredSlots.delete(existing.slot);
    }
    this._revision++;
    return true;
  }

  /** Reclaim GPU slots retired by earlier `remove()` calls once active shatter/fracture pools have been cleared. */
  reclaimRetiredSlots(): void {
    for (const slot of this._retiredSlots) {
      const owner = this._slotOwners[slot];
      if (owner !== undefined && !this._materials.has(owner)) {
        this._slotOwners[slot] = undefined;
      }
    }
    this._retiredSlots.clear();
  }

  reset(id?: BuiltinDestructionMaterialId): void {
    const rev = ++this._revision;
    if (id !== undefined) {
      if (!isBuiltinDestructionMaterialId(id)) {
        throw new RangeError(`Material '${String(id)}' is not a built-in material.`);
      }
      const base = BUILTIN_DESTRUCTION_MATERIALS[id];
      this._materials.set(
        id,
        _freezeSnapshot(
          base.id,
          base.label,
          true,
          rev,
          base.slot,
          base.properties,
          base.overrides,
          base.fallbackInteriorRgba
        )
      );
      return;
    }
    // Reset all built-ins to factory defaults and remove custom materials & bindings.
    for (const [matId, snap] of this._materials.entries()) {
      if (!snap.builtin) {
        this._retiredSlots.add(snap.slot);
        this._materials.delete(matId);
      }
    }
    this._bindings.clear();
    for (const builtinId of BUILTIN_DESTRUCTION_MATERIAL_IDS) {
      const base = BUILTIN_DESTRUCTION_MATERIALS[builtinId];
      this._materials.set(
        builtinId,
        _freezeSnapshot(
          base.id,
          base.label,
          true,
          rev,
          base.slot,
          base.properties,
          base.overrides,
          base.fallbackInteriorRgba
        )
      );
      this._slotOwners[base.slot] = builtinId;
    }
  }

  bind(rules: readonly DestructionMaterialBindingRule[]): void {
    const validated = rules.map((r) => readDestructionMaterialBindingRule(r));
    for (const rule of validated) {
      if (!this._materials.has(rule.materialId)) {
        throw new RangeError(`Cannot bind unknown destruction material '${rule.materialId}'.`);
      }
    }
    for (const rule of validated) {
      this._bindings.set(_bindingKey(rule.target), rule);
    }
    this._revision++;
  }

  /** Remove a specific binding rule by target without clearing unrelated rules on the same model. */
  removeBinding(target: DestructionMaterialBindingTarget): boolean {
    const normalized = readDestructionMaterialBindingTarget(target);
    const key = _bindingKey(normalized);
    if (!this._bindings.delete(key)) {
      return false;
    }
    this._revision++;
    return true;
  }

  clearBindings(modelId?: number): void {
    if (modelId === undefined) {
      if (this._bindings.size === 0) {
        return;
      }
      this._bindings.clear();
      this._revision++;
      return;
    }
    let changed = false;
    for (const [key, rule] of this._bindings.entries()) {
      if (rule.target.modelId === modelId) {
        this._bindings.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this._revision++;
    }
  }

  /**
   * Resolve the effective physical material using the strict 6-level opt-in precedence chain:
   * explicit call > feature > component > model > model-scoped materialClass > global materialClass.
   * Returns `undefined` when no physical material is assigned (geometry without physical material does not participate in physics).
   */
  resolve(ctx: DestructionMaterialResolveContext): DestructionMaterialSnapshot | undefined {
    if (ctx.explicitMaterial !== undefined && ctx.explicitMaterial !== 'auto') {
      const explicit = this._materials.get(ctx.explicitMaterial);
      if (explicit === undefined) {
        throw new RangeError(`Destruction material '${ctx.explicitMaterial}' is not registered.`);
      }
      return explicit;
    }
    const matClass: 'translucent' | 'opaque' = ctx.translucent ? 'translucent' : 'opaque';
    if (ctx.modelId !== undefined) {
      if (ctx.featureId !== undefined) {
        const hit = this._bindings.get(`feature:${ctx.modelId}:${ctx.featureId.toString()}`);
        if (hit !== undefined) {
          const snap = this._materials.get(hit.materialId);
          if (snap !== undefined) {
            return snap;
          }
        }
      }
      if (ctx.component !== undefined) {
        const hit = this._bindings.get(`component:${ctx.modelId}:${ctx.component}`);
        if (hit !== undefined) {
          const snap = this._materials.get(hit.materialId);
          if (snap !== undefined) {
            return snap;
          }
        }
      }
      const modelHit = this._bindings.get(`model:${ctx.modelId}`);
      if (modelHit !== undefined) {
        const snap = this._materials.get(modelHit.materialId);
        if (snap !== undefined) {
          return snap;
        }
      }
      const modelClassHit = this._bindings.get(`class:${ctx.modelId}:${matClass}`);
      if (modelClassHit !== undefined) {
        const snap = this._materials.get(modelClassHit.materialId);
        if (snap !== undefined) {
          return snap;
        }
      }
    }
    const globalClassHit = this._bindings.get(`class:*:${matClass}`);
    if (globalClassHit !== undefined) {
      const snap = this._materials.get(globalClassHit.materialId);
      if (snap !== undefined) {
        return snap;
      }
    }
    return undefined;
  }

  /** Return true if a model participates in physical interaction under the given material filter. */
  hasModelPhysics(modelId: number, materialFilter: 'glass' | 'opaque' | 'all' = 'all'): boolean {
    const checkTrans = materialFilter === 'glass' || materialFilter === 'all';
    const checkOpaque = materialFilter === 'opaque' || materialFilter === 'all';
    if (this._bindings.has(`model:${modelId}`)) {
      return true;
    }
    if (checkTrans && (this._bindings.has(`class:${modelId}:translucent`) || this._bindings.has('class:*:translucent'))) {
      return true;
    }
    if (checkOpaque && (this._bindings.has(`class:${modelId}:opaque`) || this._bindings.has('class:*:opaque'))) {
      return true;
    }
    for (const rule of this._bindings.values()) {
      if (
        rule.target.modelId === modelId &&
        (rule.target.kind === 'component' || rule.target.kind === 'feature')
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Resolve the coarse model/class physical material driving GPU mass destruction (`FeatureTransformProgram`).
   * Returns `undefined` when the model has no physical material assigned for `materialFilter`.
   */
  resolveMassMaterial(
    modelId: number | undefined,
    materialFilter: 'glass' | 'opaque' | 'all',
    explicitMaterial?: DestructionMaterialId
  ): DestructionMaterialSnapshot | undefined {
    if (explicitMaterial !== undefined && explicitMaterial !== 'auto') {
      return this.resolve({ explicitMaterial, translucent: materialFilter !== 'opaque' });
    }
    if (materialFilter === 'glass') {
      return this.resolve({ ...(modelId === undefined ? {} : { modelId }), translucent: true });
    }
    if (materialFilter === 'opaque') {
      return this.resolve({ ...(modelId === undefined ? {} : { modelId }), translucent: false });
    }
    return (
      this.resolve({ ...(modelId === undefined ? {} : { modelId }), translucent: true }) ??
      this.resolve({ ...(modelId === undefined ? {} : { modelId }), translucent: false })
    );
  }

  exportProfile(): DestructionMaterialProfileJson {
    const defs: DestructionMaterialDefinition[] = [];
    for (const snap of this._materials.values()) {
      const isModifiedBuiltin = snap.builtin && this._isBuiltinModified(snap);
      if (!snap.builtin || isModifiedBuiltin) {
        defs.push(
          Object.freeze({
            id: snap.id,
            domain: 'rigidBody',
            label: snap.label,
            properties: Object.freeze({ ...snap.properties }),
            ...(Object.keys(snap.overrides).length > 0
              ? { overrides: Object.freeze({ ...snap.overrides }) }
              : {}),
            fallbackInteriorRgba: snap.fallbackInteriorRgba,
          })
        );
      }
    }
    const bindings = Array.from(this._bindings.values()).map((rule) =>
      serializeDestructionMaterialBinding(rule)
    );
    return Object.freeze({
      version: 1,
      materials: Object.freeze(defs),
      bindings: Object.freeze(bindings),
    });
  }

  importProfile(profileInput: DestructionMaterialProfileJson): void {
    const profile = readDestructionMaterialProfile(profileInput);
    // Validate atomically in a scratch copy before mutating live state.
    const nextStore = new DestructionMaterialStore();
    for (const def of profile.materials) {
      if (isBuiltinDestructionMaterialId(def.id)) {
        nextStore.update(def.id, {
          ...(def.label === undefined ? {} : { label: def.label }),
          ...(def.properties === undefined ? {} : { properties: def.properties }),
          ...(def.overrides === undefined ? {} : { overrides: def.overrides }),
          ...(def.fallbackInteriorRgba === undefined
            ? {}
            : { fallbackInteriorRgba: def.fallbackInteriorRgba }),
        });
      } else {
        nextStore.register(def, { overwrite: true });
      }
    }
    nextStore.bind(profile.bindings.map((r) => readDestructionMaterialBindingRule(r)));

    // Commit validated state while preserving ABA protection on retired custom slots.
    const rev = ++this._revision;
    for (const [oldId, oldSnap] of this._materials.entries()) {
      if (!oldSnap.builtin && !nextStore.has(oldId)) {
        this._retiredSlots.add(oldSnap.slot);
      }
    }
    this._materials.clear();
    for (const snap of nextStore.list()) {
      const slot = snap.builtin ? snap.slot : (this._findOwnerSlot(snap.id) ?? this._allocateSlot(snap.id));
      this._materials.set(
        snap.id,
        _freezeSnapshot(
          snap.id,
          snap.label,
          snap.builtin,
          rev,
          slot,
          snap.properties,
          snap.overrides,
          snap.fallbackInteriorRgba
        )
      );
      this._slotOwners[slot] = snap.id;
    }
    this._bindings.clear();
    for (const rule of nextStore.listBindings()) {
      this._bindings.set(_bindingKey(rule.target), rule);
    }
  }

  toSyncPayload(): DestructionMaterialSyncPayload {
    return Object.freeze({
      revision: this._revision,
      materials: this.list(),
      bindings: Object.freeze(
        Array.from(this._bindings.values()).map((r) => serializeDestructionMaterialBinding(r))
      ),
    });
  }

  applySyncPayload(payload: DestructionMaterialSyncPayload): boolean {
    if (payload.revision < this._revision) {
      return false;
    }
    this._revision = payload.revision;
    this._materials.clear();
    this._slotOwners.fill(undefined);
    for (const snap of payload.materials) {
      const frozen = _freezeSnapshot(
        snap.id,
        snap.label,
        snap.builtin,
        snap.revision,
        snap.slot,
        snap.properties,
        snap.overrides,
        snap.fallbackInteriorRgba
      );
      this._materials.set(frozen.id, frozen);
      if (frozen.slot >= 0 && frozen.slot < GPU_DESTRUCTION_MATERIAL_MAX_SLOTS) {
        this._slotOwners[frozen.slot] = frozen.id;
      }
    }
    this._bindings.clear();
    for (const rawRule of payload.bindings) {
      const rule = readDestructionMaterialBindingRule(rawRule);
      this._bindings.set(_bindingKey(rule.target), rule);
    }
    return true;
  }

  /** Pack all active slots into a 256 x 8 float array (8192B) for direct GPU upload. */
  packGpuTable(
    target = new Float32Array(GPU_DESTRUCTION_MATERIAL_MAX_SLOTS * GPU_DESTRUCTION_MATERIAL_FLOATS_PER_SLOT)
  ): Float32Array {
    // Fill unused slots with glass fallback so an out-of-range lookup stays numerically safe.
    const fallback = this._materials.get('glass') ?? BUILTIN_DESTRUCTION_MATERIALS.glass;
    for (let s = 0; s < GPU_DESTRUCTION_MATERIAL_MAX_SLOTS; s++) {
      const owner = this._slotOwners[s];
      const snap = owner !== undefined ? this._materials.get(owner) : undefined;
      packGpuDestructionMaterialSlot(snap ?? fallback, target, s);
    }
    return target;
  }

  /** Compute the lowest effective secondary-fracture impulse across active materials so GPU/WASM pre-filters never drop valid hits. */
  computeMinSecondaryImpulse(): number {
    let minImpulse = 3.2;
    for (const snap of this._materials.values()) {
      const derived = deriveDestructionPhysics(snap);
      if (derived.allowSecondaryFracture && derived.impactBreakImpulse < minImpulse) {
        minImpulse = derived.impactBreakImpulse;
      }
    }
    return minImpulse;
  }

  private _seedBuiltins(): void {
    for (const id of BUILTIN_DESTRUCTION_MATERIAL_IDS) {
      const base = BUILTIN_DESTRUCTION_MATERIALS[id];
      this._materials.set(id, base);
      this._slotOwners[base.slot] = id;
    }
  }

  private _findOwnerSlot(id: DestructionMaterialId): number | undefined {
    for (let i = BUILTIN_DESTRUCTION_MATERIAL_IDS.length; i < GPU_DESTRUCTION_MATERIAL_MAX_SLOTS; i++) {
      if (this._slotOwners[i] === id && !this._retiredSlots.has(i)) {
        return i;
      }
    }
    return undefined;
  }

  private _allocateSlot(id: DestructionMaterialId): number {
    for (let i = BUILTIN_DESTRUCTION_MATERIAL_IDS.length; i < GPU_DESTRUCTION_MATERIAL_MAX_SLOTS; i++) {
      if (this._slotOwners[i] === undefined && !this._retiredSlots.has(i)) {
        this._slotOwners[i] = id;
        return i;
      }
    }
    throw new RangeError(
      `Destruction material GPU slot table is full (${GPU_DESTRUCTION_MATERIAL_MAX_SLOTS} slots; clear active fractures to reclaim retired custom slots).`
    );
  }

  private _isBuiltinModified(snap: DestructionMaterialSnapshot): boolean {
    if (!isBuiltinDestructionMaterialId(snap.id)) {
      return true;
    }
    const base = BUILTIN_DESTRUCTION_MATERIALS[snap.id];
    const p = snap.properties;
    const bp = base.properties;
    if (
      snap.label !== base.label ||
      p.density !== bp.density ||
      p.strength !== bp.strength ||
      p.brittleness !== bp.brittleness ||
      p.restitution !== bp.restitution ||
      p.friction !== bp.friction ||
      p.fractureType !== bp.fractureType ||
      Object.keys(snap.overrides).length > 0
    ) {
      return true;
    }
    for (let i = 0; i < 4; i++) {
      if (snap.fallbackInteriorRgba[i] !== base.fallbackInteriorRgba[i]) {
        return true;
      }
    }
    return false;
  }
}
