import { captureResourceFields } from '../data/ResourceRequest.js';
import { readOriginEcef } from '../protocol/FeatureTransformProgramProtocol.js';
import type { RbVec3 } from '../protocol/RigidBodyProtocol.js';
import {
  isValidDestructionMaterialId,
  type DestructionMaterialId,
} from './DestructionMaterialProtocol.js';

/** Material filter for mass destruction (`'opaque'` and `'solid'` both match solid opaque/masked structural members). */
export type MassDestructionMaterialFilter = 'glass' | 'opaque' | 'solid' | 'all';

/**
 * Destruction granularity separating full-building GPU rigid-body feature detachment from CPU triangle-mesh slicing.
 * - `'feature'`: GPU per-feature rigid-body physics via stateful `FeatureTransformProgram` (0 CPU slicing, supports 100% of a skyscraper at 240 FPS).
 * - `'primitive'`: CPU triangle-mesh fracture (`FeatureFractureRuntime`, radial glass / 3D Voronoi / wood splinter).
 * - `'hybrid'`: full-building GPU `'feature'` detachment layered with a budgeted local `'primitive'` high-energy glass shatter stream.
 */
export type DestructionGranularity = 'feature' | 'primitive' | 'hybrid';

/** Spatial targeting scope for mass destruction. */
export type MassDestructionScope = 'building' | 'volume';

/** How selected intact features detach from the structure. */
export type MassDetachmentMode = 'progressive' | 'instant';

/** Driving physical effect for mass destruction. */
export type MassDestructionEffectKind = 'tornado' | 'blast';

export interface MassDestructionTargetOptions {
  /** Which material classes to target (default `'glass'`). */
  readonly materialFilter?: MassDestructionMaterialFilter | undefined;
  /** Whole-building sweep or localized spherical/cylindrical volume (default `'building'`). */
  readonly scope?: MassDestructionScope | undefined;
  /**
   * Fraction of matching intact features eligible to detach in `[0, 1]` (default `1.0`).
   * Setting `1.0` detaches 100% of all matching features across the entire building.
   */
  readonly detachRatio?: number | undefined;
  /** Vertical height bounds `[minZ, maxZ]` in ENU meters relative to `originEcef` (default `[0, 560]`). */
  readonly heightRange?: readonly [number, number] | undefined;
  /** Local ENU center used when `scope === 'volume'` or for `'blast'` origin (default `[0, 0, 120]`). */
  readonly volumeCenter?: RbVec3 | undefined;
  /** Horizontal/spherical radius in meters used when `scope === 'volume'` (default `85`). */
  readonly volumeRadius?: number | undefined;
  /** Optional explicit model IDs to include; omits to target every mounted model. */
  readonly modelIds?: readonly number[] | undefined;
  /** Optional explicit interactive destruction material ID overriding scene/class bindings for this session. */
  readonly materialId?: DestructionMaterialId | undefined;
}

export interface MassDestructionDetachmentOptions {
  /** `'progressive'` peels in localized batches along the moving tornado column; `'instant'` is used by `'blast'`. */
  readonly mode?: MassDetachmentMode | undefined;
  /** Normalized wind-fatigue threshold in `[0, 1]` required for a panel inside the tornado column to detach (default `0.38`). */
  readonly windThreshold?: number | undefined;
  /** Vertical spiral sweep speed of the tornado peeling focus in m/s (default `40`). */
  readonly sweepSpeed?: number | undefined;
  /** Horizontal tornado column contact radius against the facade in meters (default `36`). */
  readonly stripRadius?: number | undefined;
  /** Vertical height of the active tornado peeling band in meters (default `80`). */
  readonly stripBandHeight?: number | undefined;
  /** Per-feature structural bond jitter in `[0, 1]` creating organic staggered batch detachment (default `0.55`). */
  readonly detachJitter?: number | undefined;
  /** Deterministic hash seed for per-feature selection & detachment jitter (default `1337`). */
  readonly seed?: number | undefined;
}

/** Enhanced Fujita (EF) tornado intensity rating derived from 3-second core tangential wind speed. */
export type TornadoEfRating = 'EF2' | 'EF3' | 'EF4' | 'EF5';

/** Physically linked tornado parameters derived from core tangential wind speed (m/s) and gravity scale. */
export interface DerivedTornadoPhysics {
  readonly windSpeed: number;
  readonly efRating: TornadoEfRating;
  readonly swirlStrength: number;
  readonly upwardLift: number;
  readonly inwardPull: number;
  readonly turbulence: number;
  /** Physical tornado / sub-vortex sweeping speed along the facade, strictly bounded in [12, 38] m/s. */
  readonly sweepSpeed: number;
  readonly orbitSpeed: number;
  /** Normalized wind-fatigue detachment threshold scaling inversely with dynamic pressure (∝ V²). */
  readonly windThreshold: number;
}

const EARTH_GRAVITY_MPS2 = 9.81;

/** Map core tangential tornado wind speed (m/s) to its Enhanced Fujita rating. */
export function getTornadoEfRating(windSpeed: number): TornadoEfRating {
  if (windSpeed >= 90) {
    return 'EF5';
  }
  if (windSpeed >= 75) {
    return 'EF4';
  }
  if (windSpeed >= 61) {
    return 'EF3';
  }
  return 'EF2';
}

/**
 * Derive meteorologically consistent vortex accelerations, dynamic-pressure detachment threshold,
 * and realistic facade sweeping speed ([12, 38] m/s) from core tangential wind speed V (m/s).
 */
export function deriveTornadoPhysicsFromWindSpeed(
  windSpeed: number,
  gravityScale = 2.0
): DerivedTornadoPhysics {
  const v = Math.min(140, Math.max(40, windSpeed));
  const g = Math.max(0, gravityScale) * EARTH_GRAVITY_MPS2;
  const qRel = Math.pow(v / 85, 2);
  const swirlStrength = Number(Math.min(96, Math.max(28, v * 0.66)).toFixed(2));
  const upwardLift = Number(Math.min(76, Math.max(20, g * 1.45 + (v - 55) * 0.4)).toFixed(2));
  const inwardPull = Number(Math.min(48, Math.max(14, swirlStrength * 0.48)).toFixed(2));
  const turbulence = Number(Math.min(20, Math.max(6, v * 0.13)).toFixed(2));
  // Real tornado translation / sub-vortex sweeping speed stays within 12-38 m/s (43-137 km/h), never 120 m/s.
  const sweepSpeed = Number(Math.min(38, Math.max(12, 12 + (v - 55) * 0.34)).toFixed(1));
  const orbitSpeed = Number(Math.min(0.95, Math.max(0.42, 0.42 + (v - 55) * 0.0075)).toFixed(3));
  const windThreshold = Number(Math.min(0.72, Math.max(0.14, 0.4 / Math.max(qRel, 0.25))).toFixed(3));
  return Object.freeze({
    windSpeed: v,
    efRating: getTornadoEfRating(v),
    swirlStrength,
    upwardLift,
    inwardPull,
    turbulence,
    sweepSpeed,
    orbitSpeed,
    windThreshold,
  });
}

export interface MassDestructionPhysicsOptions {
  /** Core tornado tangential wind speed in m/s (`55-135` m/s covers EF2-extreme EF5; default `85` m/s = EF4). */
  readonly windSpeed?: number | undefined;
  /** World gravity scale relative to 9.81 m/s² (default `2.0`, i.e. 19.62 m/s²). */
  readonly gravityScale?: number | undefined;
  /** Tangential Rankine vortex swirl acceleration in m/s² (default `58`). */
  readonly swirlStrength?: number | undefined;
  /** Vertical vortex suction lift acceleration in m/s² (default `46`). */
  readonly upwardLift?: number | undefined;
  /** Radial inward suction acceleration in m/s² (default `26`). */
  readonly inwardPull?: number | undefined;
  /** Multi-frequency aerodynamic turbulence amplitude in m/s² (default `11`). */
  readonly turbulence?: number | undefined;
  /** Quadratic aerodynamic drag multiplier in `[0.1, 5.0]` (default `1.0`). */
  readonly aeroDragScale?: number | undefined;
  /** Horizontal ENU center offset `[eastMeters, northMeters]` of the tornado base relative to building origin (default `[0, 0]`). */
  readonly centerOffset?: readonly [number, number] | undefined;
  /** Upper-funnel horizontal expansion & centrifugal spread multiplier in `[0.4, 2.8]` (default `1.5`). */
  readonly funnelSpread?: number | undefined;
  /** Base tornado eyewall core radius near ground level in meters in `[18, 120]` (default `44`). */
  readonly coreRadius?: number | undefined;
  /** Funnel orbit radius around `centerOffset` in meters (`0` = centered stationary vortex, default `22`). */
  readonly orbitRadius?: number | undefined;
  /** Funnel angular orbit speed in rad/s (default `0.65`). */
  readonly orbitSpeed?: number | undefined;
  /** Outer vortex influence radius in meters (default `360`). */
  readonly vortexRadius?: number | undefined;
  /** Inset structural core repulsion cylinder radius in meters to keep flying panels outside the core (default `24`). */
  readonly buildingCoreRadius?: number | undefined;
  /** Upper height ceiling in ENU meters where vertical suction tapers off so debris stays realistic (default `480`). */
  readonly roofCeiling?: number | undefined;
  /** Ground collision plane elevation in ENU meters relative to `originEcef` (default `0`). */
  readonly groundHeight?: number | undefined;
  /** Initial radial burst speed in m/s used by `'blast'` effect or `'instant'` detachment (default `26`). */
  readonly blastImpulse?: number | undefined;
}

export interface MassDestructionShatterOptions {
  /** Number of sharp 3D glass shards spawned per peeled panel on GPU (`0` = intact pane, `3-16` default `6`). */
  readonly gpuShardsPerPanel?: number | undefined;
  /** Initial micro-burst velocity multiplier separating newly shattered shards (default `1.0`). */
  readonly shatterBurstScale?: number | undefined;
  /** Fraction of peeled panels kept as large intact remnants for visual scale contrast in `[0, 1]` (default `0.06`). */
  readonly keepIntactPanelRatio?: number | undefined;
  /** Fraction of nearby panels sampled into real CPU triangle-mesh shards in `'hybrid'` / `'primitive'` modes (default `0.25`). */
  readonly shatterRatio?: number | undefined;
  /** Scale-adaptive single-panel shard fineness in `[0.05, 1.0]` (default `0.40`). */
  readonly shatterDensity?: number | undefined;
  /** Hard upper budget on active Primitive shards spawned in `'hybrid'` mode to preserve 240 FPS (default `480`). */
  readonly maxActiveShards?: number | undefined;
  /** Panels shattered per wave in `'hybrid'` / `'primitive'` modes (default `3`). */
  readonly targetsPerWave?: number | undefined;
  /** Interval in ms between local shatter waves (default `540`). */
  readonly waveIntervalMs?: number | undefined;
  /** Maximum local shatter waves before capping CPU slicing (default `12`). */
  readonly maxWaves?: number | undefined;
}

/** Real-time 3D GPU vortex streamline curve visualization options (speed-colored green -> yellow -> red). */
export interface MassDestructionStreamlineOptions {
  /** Render live 3D vortex flow streamlines around the tornado funnel (default `true` for tornado, `false` for blast). */
  readonly enabled?: boolean | undefined;
  /** Number of 3D streamline ribbons rendered on GPU in `[0, 1024]` (default `280`). */
  readonly count?: number | undefined;
  /** Base ribbon half-width scale in meters in `[0.2, 3.0]` (default `0.95`). */
  readonly width?: number | undefined;
  /** Overall ribbon opacity/luminance multiplier in `[0.05, 1.5]` (default `0.62`). */
  readonly opacity?: number | undefined;
  /**
   * Lower reference speed (m/s) mapped to cool green (`0` = auto-anchor at ~34% of current `windSpeed`
   * so high-EF tornados retain a balanced green-yellow-red gradient instead of saturating red).
   */
  readonly speedMin?: number | undefined;
  /** Optional upper reference speed (m/s) mapped to red (`0` = auto-anchor at current `windSpeed`). */
  readonly speedMax?: number | undefined;
  /** Helical winding tightness multiplier in `[0.4, 2.5]` (default `1.15`). */
  readonly swirlTurns?: number | undefined;
}

export interface MassDestructionOptions {
  /** Physical driving effect (`'tornado'` default or `'blast'`). */
  readonly effect?: MassDestructionEffectKind | undefined;
  /** Execution granularity (`'feature'` default, `'hybrid'`, or `'primitive'`). */
  readonly granularity?: DestructionGranularity | undefined;
  /** Optional Float64 ECEF anchor at the building ground center; establishes exact ENU meters and ground height 0. */
  readonly originEcef?: readonly [number, number, number] | undefined;
  readonly target?: MassDestructionTargetOptions | undefined;
  readonly detachment?: MassDestructionDetachmentOptions | undefined;
  readonly physics?: MassDestructionPhysicsOptions | undefined;
  readonly shatter?: MassDestructionShatterOptions | undefined;
  readonly streamlines?: MassDestructionStreamlineOptions | undefined;
  /** Optional physics field id used by `'primitive'` / `'hybrid'` modes (default `1002`). */
  readonly fieldId?: number | undefined;
}

export interface NormalizedMassDestructionTarget {
  readonly materialFilter: 'glass' | 'opaque' | 'all';
  readonly scope: MassDestructionScope;
  readonly detachRatio: number;
  readonly heightRange: readonly [number, number];
  readonly volumeCenter: RbVec3;
  readonly volumeRadius: number;
  readonly modelIds: readonly number[] | undefined;
  readonly materialId: DestructionMaterialId | undefined;
}

export interface NormalizedMassDestructionDetachment {
  readonly mode: MassDetachmentMode;
  readonly windThreshold: number;
  readonly sweepSpeed: number;
  readonly stripRadius: number;
  readonly stripBandHeight: number;
  readonly detachJitter: number;
  readonly seed: number;
}

export interface NormalizedMassDestructionPhysics {
  readonly windSpeed: number;
  readonly gravityScale: number;
  readonly swirlStrength: number;
  readonly upwardLift: number;
  readonly inwardPull: number;
  readonly turbulence: number;
  readonly aeroDragScale: number;
  readonly centerOffset: readonly [number, number];
  readonly funnelSpread: number;
  readonly coreRadius: number;
  readonly orbitRadius: number;
  readonly orbitSpeed: number;
  readonly vortexRadius: number;
  readonly buildingCoreRadius: number;
  readonly roofCeiling: number;
  readonly groundHeight: number;
  readonly blastImpulse: number;
}

export interface NormalizedMassDestructionStreamlines {
  readonly enabled: boolean;
  readonly count: number;
  readonly width: number;
  readonly opacity: number;
  readonly speedMin: number;
  readonly speedMax: number;
  readonly swirlTurns: number;
}

export interface NormalizedMassDestructionShatter {
  readonly gpuShardsPerPanel: number;
  readonly shatterBurstScale: number;
  readonly keepIntactPanelRatio: number;
  readonly shatterRatio: number;
  readonly shatterDensity: number;
  readonly maxActiveShards: number;
  readonly targetsPerWave: number;
  readonly waveIntervalMs: number;
  readonly maxWaves: number;
}

export interface NormalizedMassDestructionOptions {
  readonly effect: MassDestructionEffectKind;
  readonly granularity: DestructionGranularity;
  readonly originEcef: readonly [number, number, number] | undefined;
  readonly target: NormalizedMassDestructionTarget;
  readonly detachment: NormalizedMassDestructionDetachment;
  readonly physics: NormalizedMassDestructionPhysics;
  readonly shatter: NormalizedMassDestructionShatter;
  readonly streamlines: NormalizedMassDestructionStreamlines;
  readonly fieldId: number;
}

/** Live runtime uniform patch applied without recompiling the GPU FeatureTransformProgram. */
export interface MassDestructionRuntimePatch {
  readonly windEnabled?: boolean | undefined;
  readonly windSpeed?: number | undefined;
  readonly detachRatio?: number | undefined;
  readonly detachmentMode?: MassDetachmentMode | undefined;
  readonly windThreshold?: number | undefined;
  readonly sweepSpeed?: number | undefined;
  readonly centerOffset?: readonly [number, number] | undefined;
  readonly funnelSpread?: number | undefined;
  readonly coreRadius?: number | undefined;
  readonly orbitRadius?: number | undefined;
  readonly orbitSpeed?: number | undefined;
  readonly vortexRadius?: number | undefined;
  readonly gravityScale?: number | undefined;
  readonly swirlStrength?: number | undefined;
  readonly upwardLift?: number | undefined;
  readonly inwardPull?: number | undefined;
  readonly turbulence?: number | undefined;
  readonly aeroDragScale?: number | undefined;
  readonly gpuShardsPerPanel?: number | undefined;
  readonly shatterBurstScale?: number | undefined;
  readonly keepIntactPanelRatio?: number | undefined;
  readonly streamlineEnabled?: boolean | undefined;
  readonly streamlineCount?: number | undefined;
  readonly streamlineWidth?: number | undefined;
  readonly streamlineOpacity?: number | undefined;
  readonly streamlineSpeedMin?: number | undefined;
  readonly streamlineSpeedMax?: number | undefined;
  readonly streamlineSwirlTurns?: number | undefined;
  readonly materialId?: DestructionMaterialId | undefined;
  readonly materialBondFactor?: number | undefined;
  readonly materialRestitution?: number | undefined;
  readonly materialFriction?: number | undefined;
  readonly materialSlot?: number | undefined;
  readonly materialDensityTons?: number | undefined;
  readonly materialDragScale?: number | undefined;
}

const TOP_FIELDS = new Set([
  'effect',
  'granularity',
  'originEcef',
  'target',
  'detachment',
  'physics',
  'shatter',
  'streamlines',
  'fieldId',
]);

const TARGET_FIELDS = new Set([
  'materialFilter',
  'scope',
  'detachRatio',
  'heightRange',
  'volumeCenter',
  'volumeRadius',
  'modelIds',
  'materialId',
]);

const DETACHMENT_FIELDS = new Set([
  'mode',
  'windThreshold',
  'sweepSpeed',
  'stripRadius',
  'stripBandHeight',
  'detachJitter',
  'seed',
]);

const PHYSICS_FIELDS = new Set([
  'windSpeed',
  'gravityScale',
  'swirlStrength',
  'upwardLift',
  'inwardPull',
  'turbulence',
  'aeroDragScale',
  'centerOffset',
  'funnelSpread',
  'coreRadius',
  'orbitRadius',
  'orbitSpeed',
  'vortexRadius',
  'buildingCoreRadius',
  'roofCeiling',
  'groundHeight',
  'blastImpulse',
]);

const SHATTER_FIELDS = new Set([
  'gpuShardsPerPanel',
  'shatterBurstScale',
  'keepIntactPanelRatio',
  'shatterRatio',
  'shatterDensity',
  'maxActiveShards',
  'targetsPerWave',
  'waveIntervalMs',
  'maxWaves',
]);

const STREAMLINE_FIELDS = new Set([
  'enabled',
  'count',
  'width',
  'opacity',
  'speedMin',
  'speedMax',
  'swirlTurns',
]);

const PATCH_FIELDS = new Set([
  'windEnabled',
  'windSpeed',
  'detachRatio',
  'detachmentMode',
  'windThreshold',
  'sweepSpeed',
  'centerOffset',
  'funnelSpread',
  'coreRadius',
  'orbitRadius',
  'orbitSpeed',
  'vortexRadius',
  'gravityScale',
  'swirlStrength',
  'upwardLift',
  'inwardPull',
  'turbulence',
  'aeroDragScale',
  'gpuShardsPerPanel',
  'shatterBurstScale',
  'keepIntactPanelRatio',
  'streamlineEnabled',
  'streamlineCount',
  'streamlineWidth',
  'streamlineOpacity',
  'streamlineSpeedMin',
  'streamlineSpeedMax',
  'streamlineSwirlTurns',
  'materialId',
  'materialBondFactor',
  'materialRestitution',
  'materialFriction',
  'materialSlot',
  'materialDensityTons',
  'materialDragScale',
]);

function _readFiniteInRange(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  label: string
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${label} must be a finite number in [${min}, ${max}].`);
  }
  return value;
}

function _readIntInRange(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} must be an integer in [${min}, ${max}].`);
  }
  return value;
}

function _readCenterOffset(
  value: unknown,
  fallback: readonly [number, number],
  label: string
): readonly [number, number] {
  if (value === undefined) {
    return fallback;
  }
  if (!Array.isArray(value) || value.length !== 2) {
    throw new TypeError(`${label} must be a 2-element [eastMeters, northMeters] array.`);
  }
  const x = value[0];
  const y = value[1];
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < -600 ||
    x > 600 ||
    y < -600 ||
    y > 600
  ) {
    throw new RangeError(`${label} elements must be finite numbers in [-600, 600].`);
  }
  return Object.freeze([x, y] as const);
}

function _readVec3(value: unknown, fallback: RbVec3, label: string): RbVec3 {
  if (value === undefined) {
    return fallback;
  }
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${label} must be a 3-element finite number array.`);
  }
  const x = value[0];
  const y = value[1];
  const z = value[2];
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof z !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  ) {
    throw new RangeError(`${label} elements must be finite numbers.`);
  }
  return Object.freeze([x, y, z] as const);
}

function _readHeightRange(value: unknown): readonly [number, number] {
  if (value === undefined) {
    return Object.freeze([0, 560] as const);
  }
  if (!Array.isArray(value) || value.length !== 2) {
    throw new TypeError('target.heightRange must be a 2-element [minZ, maxZ] array.');
  }
  const minZ = value[0];
  const maxZ = value[1];
  if (
    typeof minZ !== 'number' ||
    typeof maxZ !== 'number' ||
    !Number.isFinite(minZ) ||
    !Number.isFinite(maxZ) ||
    minZ > maxZ ||
    minZ < -500 ||
    maxZ > 5000
  ) {
    throw new RangeError('target.heightRange must satisfy -500 <= minZ <= maxZ <= 5000.');
  }
  return Object.freeze([minZ, maxZ] as const);
}

function _readModelIds(value: unknown): readonly number[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new TypeError('target.modelIds must be an array of positive safe integers.');
  }
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const id = value[i];
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
      throw new RangeError(`target.modelIds[${i}] must be a positive safe integer.`);
    }
    out.push(id);
  }
  return out.length === 0 ? undefined : Object.freeze(out);
}

function _readGranularity(value: unknown): DestructionGranularity {
  if (value === undefined) {
    return 'feature';
  }
  if (value === 'feature' || value === 'primitive' || value === 'hybrid') {
    return value;
  }
  throw new TypeError(
    `Unsupported destruction granularity: ${String(value)}. Expected 'feature', 'primitive', or 'hybrid'.`
  );
}

function _readEffectKind(value: unknown): MassDestructionEffectKind {
  if (value === undefined) {
    return 'tornado';
  }
  if (value === 'tornado' || value === 'blast') {
    return value;
  }
  throw new TypeError(
    `Unsupported mass destruction effect: ${String(value)}. Expected 'tornado' or 'blast'.`
  );
}

function _readMaterialFilter(value: unknown): 'glass' | 'opaque' | 'all' {
  if (value === undefined) {
    return 'glass';
  }
  if (value === 'glass' || value === 'opaque' || value === 'all') {
    return value;
  }
  if (value === 'solid') {
    return 'opaque';
  }
  throw new TypeError(
    `Unsupported target.materialFilter: ${String(value)}. Expected 'glass', 'opaque', 'solid', or 'all'.`
  );
}

function _readScope(value: unknown): MassDestructionScope {
  if (value === undefined) {
    return 'building';
  }
  if (value === 'building' || value === 'volume') {
    return value;
  }
  throw new TypeError(`Unsupported target.scope: ${String(value)}. Expected 'building' or 'volume'.`);
}

function _readDetachmentMode(value: unknown, fallback: MassDetachmentMode): MassDetachmentMode {
  if (value === undefined) {
    return fallback;
  }
  if (value === 'progressive' || value === 'instant') {
    return value;
  }
  throw new TypeError(`Unsupported detachment.mode: ${String(value)}. Expected 'progressive' or 'instant'.`);
}

function _readOptionalMaterialId(value: unknown, label: string): DestructionMaterialId | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isValidDestructionMaterialId(value)) {
    throw new TypeError(`${label} must be a valid destruction material identifier.`);
  }
  return value;
}

/** Validate and normalize external `MassDestructionOptions` at the public API boundary. */
export function readMassDestructionOptions(value?: unknown): NormalizedMassDestructionOptions {
  const raw =
    value === undefined
      ? ({} as Record<string, unknown>)
      : captureResourceFields(value, TOP_FIELDS, 'mass destruction options');

  const effect = _readEffectKind(raw.effect);
  const granularity = _readGranularity(raw.granularity);
  const originEcef = readOriginEcef(raw.originEcef, 'massDestruction.originEcef');
  const fieldId = _readIntInRange(raw.fieldId, 1002, 1, 0x7fffffff, 'massDestruction.fieldId');

  const rawTarget =
    raw.target === undefined
      ? ({} as Record<string, unknown>)
      : captureResourceFields(raw.target, TARGET_FIELDS, 'mass destruction target');
  const target: NormalizedMassDestructionTarget = Object.freeze({
    materialFilter: _readMaterialFilter(rawTarget.materialFilter),
    scope: _readScope(rawTarget.scope),
    detachRatio: _readFiniteInRange(rawTarget.detachRatio, 1.0, 0, 1, 'target.detachRatio'),
    heightRange: _readHeightRange(rawTarget.heightRange),
    volumeCenter: _readVec3(
      rawTarget.volumeCenter,
      Object.freeze([0, 0, 120] as const),
      'target.volumeCenter'
    ),
    volumeRadius: _readFiniteInRange(rawTarget.volumeRadius, 85, 1, 2000, 'target.volumeRadius'),
    modelIds: _readModelIds(rawTarget.modelIds),
    materialId: _readOptionalMaterialId(rawTarget.materialId, 'target.materialId'),
  });

  const rawPhys =
    raw.physics === undefined
      ? ({} as Record<string, unknown>)
      : captureResourceFields(raw.physics, PHYSICS_FIELDS, 'mass destruction physics');
  const gravityScale = _readFiniteInRange(rawPhys.gravityScale, 2.0, 0, 6, 'physics.gravityScale');
  const windSpeed = _readFiniteInRange(rawPhys.windSpeed, 85, 40, 140, 'physics.windSpeed');
  const derived = deriveTornadoPhysicsFromWindSpeed(windSpeed, gravityScale);

  const rawDetach =
    raw.detachment === undefined
      ? ({} as Record<string, unknown>)
      : captureResourceFields(raw.detachment, DETACHMENT_FIELDS, 'mass destruction detachment');
  const defaultMode: MassDetachmentMode = effect === 'blast' ? 'instant' : 'progressive';
  const detachment: NormalizedMassDestructionDetachment = Object.freeze({
    mode: _readDetachmentMode(rawDetach.mode, defaultMode),
    windThreshold: _readFiniteInRange(
      rawDetach.windThreshold,
      derived.windThreshold,
      0,
      1,
      'detachment.windThreshold'
    ),
    sweepSpeed: _readFiniteInRange(rawDetach.sweepSpeed, derived.sweepSpeed, 5, 60, 'detachment.sweepSpeed'),
    stripRadius: _readFiniteInRange(rawDetach.stripRadius, 36, 10, 180, 'detachment.stripRadius'),
    stripBandHeight: _readFiniteInRange(rawDetach.stripBandHeight, 80, 15, 300, 'detachment.stripBandHeight'),
    detachJitter: _readFiniteInRange(rawDetach.detachJitter, 0.55, 0, 1, 'detachment.detachJitter'),
    seed: _readIntInRange(rawDetach.seed, 1337, 0, 0xffffffff, 'detachment.seed'),
  });

  const physics: NormalizedMassDestructionPhysics = Object.freeze({
    windSpeed,
    gravityScale,
    swirlStrength: _readFiniteInRange(
      rawPhys.swirlStrength,
      derived.swirlStrength,
      0,
      200,
      'physics.swirlStrength'
    ),
    upwardLift: _readFiniteInRange(rawPhys.upwardLift, derived.upwardLift, 0, 200, 'physics.upwardLift'),
    inwardPull: _readFiniteInRange(rawPhys.inwardPull, derived.inwardPull, 0, 150, 'physics.inwardPull'),
    turbulence: _readFiniteInRange(rawPhys.turbulence, derived.turbulence, 0, 80, 'physics.turbulence'),
    aeroDragScale: _readFiniteInRange(rawPhys.aeroDragScale, 1.0, 0.1, 5, 'physics.aeroDragScale'),
    centerOffset: _readCenterOffset(
      rawPhys.centerOffset,
      Object.freeze([0, 0] as const),
      'physics.centerOffset'
    ),
    funnelSpread: _readFiniteInRange(rawPhys.funnelSpread, 1.5, 0.4, 2.8, 'physics.funnelSpread'),
    coreRadius: _readFiniteInRange(rawPhys.coreRadius, 44, 18, 120, 'physics.coreRadius'),
    orbitRadius: _readFiniteInRange(rawPhys.orbitRadius, 22, 0, 200, 'physics.orbitRadius'),
    orbitSpeed: _readFiniteInRange(rawPhys.orbitSpeed, derived.orbitSpeed, -5, 5, 'physics.orbitSpeed'),
    vortexRadius: _readFiniteInRange(rawPhys.vortexRadius, 360, 15, 1200, 'physics.vortexRadius'),
    buildingCoreRadius: _readFiniteInRange(
      rawPhys.buildingCoreRadius,
      24,
      0,
      150,
      'physics.buildingCoreRadius'
    ),
    roofCeiling: _readFiniteInRange(rawPhys.roofCeiling, 480, 30, 1500, 'physics.roofCeiling'),
    groundHeight: _readFiniteInRange(rawPhys.groundHeight, 0, -200, 200, 'physics.groundHeight'),
    blastImpulse: _readFiniteInRange(rawPhys.blastImpulse, 26, 0, 120, 'physics.blastImpulse'),
  });

  const rawShatter =
    raw.shatter === undefined
      ? ({} as Record<string, unknown>)
      : captureResourceFields(raw.shatter, SHATTER_FIELDS, 'mass destruction shatter');
  const shatter: NormalizedMassDestructionShatter = Object.freeze({
    gpuShardsPerPanel: _readIntInRange(rawShatter.gpuShardsPerPanel, 6, 0, 16, 'shatter.gpuShardsPerPanel'),
    shatterBurstScale: _readFiniteInRange(
      rawShatter.shatterBurstScale,
      1.0,
      0.25,
      3,
      'shatter.shatterBurstScale'
    ),
    keepIntactPanelRatio: _readFiniteInRange(
      rawShatter.keepIntactPanelRatio,
      0.06,
      0,
      1,
      'shatter.keepIntactPanelRatio'
    ),
    shatterRatio: _readFiniteInRange(rawShatter.shatterRatio, 0.25, 0, 1, 'shatter.shatterRatio'),
    shatterDensity: _readFiniteInRange(rawShatter.shatterDensity, 0.4, 0.05, 1, 'shatter.shatterDensity'),
    maxActiveShards: _readIntInRange(rawShatter.maxActiveShards, 480, 32, 3000, 'shatter.maxActiveShards'),
    targetsPerWave: _readIntInRange(rawShatter.targetsPerWave, 3, 1, 12, 'shatter.targetsPerWave'),
    waveIntervalMs: _readIntInRange(rawShatter.waveIntervalMs, 540, 200, 5000, 'shatter.waveIntervalMs'),
    maxWaves: _readIntInRange(rawShatter.maxWaves, 12, 1, 60, 'shatter.maxWaves'),
  });

  const rawStream =
    raw.streamlines === undefined
      ? ({} as Record<string, unknown>)
      : captureResourceFields(raw.streamlines, STREAMLINE_FIELDS, 'mass destruction streamlines');
  let streamEnabled = effect === 'tornado';
  if (rawStream.enabled !== undefined) {
    if (typeof rawStream.enabled !== 'boolean') {
      throw new TypeError('streamlines.enabled must be a boolean.');
    }
    streamEnabled = rawStream.enabled;
  }
  const streamlines: NormalizedMassDestructionStreamlines = Object.freeze({
    enabled: streamEnabled,
    count: _readIntInRange(rawStream.count, 280, 0, 1024, 'streamlines.count'),
    width: _readFiniteInRange(rawStream.width, 0.95, 0.2, 3.0, 'streamlines.width'),
    opacity: _readFiniteInRange(rawStream.opacity, 0.62, 0.05, 1.5, 'streamlines.opacity'),
    speedMin: _readFiniteInRange(rawStream.speedMin, 0, 0, 120, 'streamlines.speedMin'),
    speedMax: _readFiniteInRange(rawStream.speedMax, 0, 0, 180, 'streamlines.speedMax'),
    swirlTurns: _readFiniteInRange(rawStream.swirlTurns, 1.15, 0.4, 2.5, 'streamlines.swirlTurns'),
  });

  return Object.freeze({
    effect,
    granularity,
    originEcef,
    target,
    detachment,
    physics,
    shatter,
    streamlines,
    fieldId,
  });
}

/** Validate a partial runtime uniform patch applied to a running mass destruction session. */
export function readMassDestructionRuntimePatch(value: unknown): MassDestructionRuntimePatch {
  const raw = captureResourceFields(value, PATCH_FIELDS, 'mass destruction runtime patch');
  const patch: {
    windEnabled?: boolean;
    windSpeed?: number;
    detachRatio?: number;
    detachmentMode?: MassDetachmentMode;
    windThreshold?: number;
    sweepSpeed?: number;
    centerOffset?: readonly [number, number];
    funnelSpread?: number;
    coreRadius?: number;
    orbitRadius?: number;
    orbitSpeed?: number;
    vortexRadius?: number;
    gravityScale?: number;
    swirlStrength?: number;
    upwardLift?: number;
    inwardPull?: number;
    turbulence?: number;
    aeroDragScale?: number;
    gpuShardsPerPanel?: number;
    shatterBurstScale?: number;
    keepIntactPanelRatio?: number;
    streamlineEnabled?: boolean;
    streamlineCount?: number;
    streamlineWidth?: number;
    streamlineOpacity?: number;
    streamlineSpeedMin?: number;
    streamlineSpeedMax?: number;
    streamlineSwirlTurns?: number;
    materialId?: DestructionMaterialId;
    materialBondFactor?: number;
    materialRestitution?: number;
    materialFriction?: number;
    materialSlot?: number;
    materialDensityTons?: number;
    materialDragScale?: number;
  } = {};
  if (raw.windEnabled !== undefined) {
    if (typeof raw.windEnabled !== 'boolean') {
      throw new TypeError('patch.windEnabled must be a boolean.');
    }
    patch.windEnabled = raw.windEnabled;
  }
  if (raw.windSpeed !== undefined) {
    patch.windSpeed = _readFiniteInRange(raw.windSpeed, 85, 40, 140, 'patch.windSpeed');
  }
  if (raw.detachRatio !== undefined) {
    patch.detachRatio = _readFiniteInRange(raw.detachRatio, 1, 0, 1, 'patch.detachRatio');
  }
  if (raw.detachmentMode !== undefined) {
    patch.detachmentMode = _readDetachmentMode(raw.detachmentMode, 'progressive');
  }
  if (raw.windThreshold !== undefined) {
    patch.windThreshold = _readFiniteInRange(raw.windThreshold, 0.4, 0, 1, 'patch.windThreshold');
  }
  if (raw.sweepSpeed !== undefined) {
    patch.sweepSpeed = _readFiniteInRange(raw.sweepSpeed, 22.2, 5, 60, 'patch.sweepSpeed');
  }
  if (raw.centerOffset !== undefined) {
    patch.centerOffset = _readCenterOffset(
      raw.centerOffset,
      Object.freeze([0, 0] as const),
      'patch.centerOffset'
    );
  }
  if (raw.funnelSpread !== undefined) {
    patch.funnelSpread = _readFiniteInRange(raw.funnelSpread, 1.5, 0.4, 2.8, 'patch.funnelSpread');
  }
  if (raw.coreRadius !== undefined) {
    patch.coreRadius = _readFiniteInRange(raw.coreRadius, 44, 18, 120, 'patch.coreRadius');
  }
  if (raw.orbitRadius !== undefined) {
    patch.orbitRadius = _readFiniteInRange(raw.orbitRadius, 22, 0, 200, 'patch.orbitRadius');
  }
  if (raw.orbitSpeed !== undefined) {
    patch.orbitSpeed = _readFiniteInRange(raw.orbitSpeed, 0.645, -5, 5, 'patch.orbitSpeed');
  }
  if (raw.vortexRadius !== undefined) {
    patch.vortexRadius = _readFiniteInRange(raw.vortexRadius, 360, 15, 1200, 'patch.vortexRadius');
  }
  if (raw.gravityScale !== undefined) {
    patch.gravityScale = _readFiniteInRange(raw.gravityScale, 2, 0, 6, 'patch.gravityScale');
  }
  if (raw.swirlStrength !== undefined) {
    patch.swirlStrength = _readFiniteInRange(raw.swirlStrength, 58, 0, 200, 'patch.swirlStrength');
  }
  if (raw.upwardLift !== undefined) {
    patch.upwardLift = _readFiniteInRange(raw.upwardLift, 46, 0, 200, 'patch.upwardLift');
  }
  if (raw.inwardPull !== undefined) {
    patch.inwardPull = _readFiniteInRange(raw.inwardPull, 26, 0, 150, 'patch.inwardPull');
  }
  if (raw.turbulence !== undefined) {
    patch.turbulence = _readFiniteInRange(raw.turbulence, 11, 0, 80, 'patch.turbulence');
  }
  if (raw.aeroDragScale !== undefined) {
    patch.aeroDragScale = _readFiniteInRange(raw.aeroDragScale, 1, 0.1, 5, 'patch.aeroDragScale');
  }
  if (raw.gpuShardsPerPanel !== undefined) {
    patch.gpuShardsPerPanel = _readIntInRange(raw.gpuShardsPerPanel, 6, 0, 16, 'patch.gpuShardsPerPanel');
  }
  if (raw.shatterBurstScale !== undefined) {
    patch.shatterBurstScale = _readFiniteInRange(
      raw.shatterBurstScale,
      1,
      0.25,
      3,
      'patch.shatterBurstScale'
    );
  }
  if (raw.keepIntactPanelRatio !== undefined) {
    patch.keepIntactPanelRatio = _readFiniteInRange(
      raw.keepIntactPanelRatio,
      0.06,
      0,
      1,
      'patch.keepIntactPanelRatio'
    );
  }
  if (raw.streamlineEnabled !== undefined) {
    if (typeof raw.streamlineEnabled !== 'boolean') {
      throw new TypeError('patch.streamlineEnabled must be a boolean.');
    }
    patch.streamlineEnabled = raw.streamlineEnabled;
  }
  if (raw.streamlineCount !== undefined) {
    patch.streamlineCount = _readIntInRange(raw.streamlineCount, 280, 0, 1024, 'patch.streamlineCount');
  }
  if (raw.streamlineWidth !== undefined) {
    patch.streamlineWidth = _readFiniteInRange(raw.streamlineWidth, 0.95, 0.2, 3.0, 'patch.streamlineWidth');
  }
  if (raw.streamlineOpacity !== undefined) {
    patch.streamlineOpacity = _readFiniteInRange(
      raw.streamlineOpacity,
      0.62,
      0.05,
      1.5,
      'patch.streamlineOpacity'
    );
  }
  if (raw.streamlineSpeedMin !== undefined) {
    patch.streamlineSpeedMin = _readFiniteInRange(
      raw.streamlineSpeedMin,
      0,
      0,
      120,
      'patch.streamlineSpeedMin'
    );
  }
  if (raw.streamlineSpeedMax !== undefined) {
    patch.streamlineSpeedMax = _readFiniteInRange(
      raw.streamlineSpeedMax,
      0,
      0,
      180,
      'patch.streamlineSpeedMax'
    );
  }
  if (raw.streamlineSwirlTurns !== undefined) {
    patch.streamlineSwirlTurns = _readFiniteInRange(
      raw.streamlineSwirlTurns,
      1.15,
      0.4,
      2.5,
      'patch.streamlineSwirlTurns'
    );
  }
  if (raw.materialId !== undefined) {
    patch.materialId = _readOptionalMaterialId(raw.materialId, 'patch.materialId')!;
  }
  if (raw.materialBondFactor !== undefined) {
    patch.materialBondFactor = _readFiniteInRange(
      raw.materialBondFactor,
      1,
      0.05,
      100,
      'patch.materialBondFactor'
    );
  }
  if (raw.materialRestitution !== undefined) {
    patch.materialRestitution = _readFiniteInRange(
      raw.materialRestitution,
      0.34,
      0,
      0.95,
      'patch.materialRestitution'
    );
  }
  if (raw.materialFriction !== undefined) {
    patch.materialFriction = _readFiniteInRange(
      raw.materialFriction,
      0.45,
      0,
      2,
      'patch.materialFriction'
    );
  }
  if (raw.materialSlot !== undefined) {
    patch.materialSlot = _readIntInRange(raw.materialSlot, 0, 0, 255, 'patch.materialSlot');
  }
  if (raw.materialDensityTons !== undefined) {
    patch.materialDensityTons = _readFiniteInRange(
      raw.materialDensityTons,
      2.5,
      0.05,
      22,
      'patch.materialDensityTons'
    );
  }
  if (raw.materialDragScale !== undefined) {
    patch.materialDragScale = _readFiniteInRange(
      raw.materialDragScale,
      1.0,
      0.2,
      4.0,
      'patch.materialDragScale'
    );
  }
  return Object.freeze(patch);
}
