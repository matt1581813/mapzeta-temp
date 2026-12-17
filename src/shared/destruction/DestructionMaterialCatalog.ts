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
  readonly kind:
    | 'registered'
    | 'updated'
    | 'removed'
    | 'reset'
    | 'bindingChanged'
    | 'imported'
    | 'domainRegistered'
    | 'domainUnregistered';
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
export const VALID_DESTRUCTION_FRACTURE_TYPES = new Set<DestructionFractureType>([
  'radial',
  'chunk',
  'splinter',
  'sheet',
]);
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

export function freezeDestructionMaterialSnapshot(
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
  _builtinMap[seed.id] = freezeDestructionMaterialSnapshot(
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
    pieceCountMultiplier = Number((0.45 + p.brittleness * 0.78).toFixed(3));
    derivedMaxPieces = Math.max(12, Math.min(128, Math.round(24 + p.brittleness * 104)));
    derivedGpuShards = Math.max(2, Math.min(10, Math.round(2 + p.brittleness * 7)));
    intactRemnantRatio = Number(Math.max(0.02, 0.24 - p.brittleness * 0.2).toFixed(2));
  }

  const maxPiecesCap = ov.maxPieces ?? derivedMaxPieces;
  const gpuShardsPerPanel = ov.gpuShardsPerPanel ?? derivedGpuShards;

  const shatterBurstScale = Number(
    Math.min(
      2.6,
      Math.max(
        0.25,
        (0.35 + 1.05 * p.brittleness * p.brittleness) * (0.72 + 0.34 * Math.log1p(p.strength / 5))
      )
    ).toFixed(3)
  );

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
