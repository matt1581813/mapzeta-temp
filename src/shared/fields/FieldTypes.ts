import type { RbVec3 } from '../protocol/RigidBodyProtocol.js';

export type PhysicsFieldKind = 'radialBlast' | 'vortex' | 'wind' | 'gravityWell';
export type PhysicsFieldFalloff = 'none' | 'linear' | 'quadratic' | 'smoothstep';
export type PhysicsFieldCenterSpace = 'sim' | 'ecef' | 'anchorRelative';

export interface PhysicsFieldOptions {
  readonly id: number;
  readonly kind: PhysicsFieldKind;
  readonly center: RbVec3;
  readonly centerSpace?: PhysicsFieldCenterSpace | undefined;
  readonly axis?: RbVec3 | undefined;
  readonly radius: number;
  readonly height?: number | undefined;
  readonly strength: number;
  readonly upwardLift?: number | undefined;
  readonly inwardPull?: number | undefined;
  readonly turbulence?: number | undefined;
  readonly angularStrength?: number | undefined;
  readonly falloff?: PhysicsFieldFalloff | undefined;
  readonly durationSeconds?: number | undefined;
  readonly oneShot?: boolean | undefined;
}

/** Fully validated, normalized physics field descriptor passed across Worker boundaries. */
export interface NormalizedPhysicsFieldDesc {
  readonly id: number;
  readonly kind: PhysicsFieldKind;
  readonly center: RbVec3;
  readonly centerSpace: PhysicsFieldCenterSpace;
  readonly axis: RbVec3;
  readonly radius: number;
  readonly height: number;
  readonly strength: number;
  readonly upwardLift: number;
  readonly inwardPull: number;
  readonly turbulence: number;
  readonly angularStrength: number;
  readonly falloff: PhysicsFieldFalloff;
  readonly durationSeconds: number;
  readonly oneShot: boolean;
}

export interface ImpactFractureOptions {
  readonly enabled?: boolean | undefined;
  readonly glassMinImpulse?: number | undefined;
  readonly solidMinImpulse?: number | undefined;
  readonly minClosingSpeed?: number | undefined;
  readonly maxAutoFractureLevel?: number | undefined;
  readonly maxConcurrentJobs?: number | undefined;
  readonly maxTriggersPerSecond?: number | undefined;
  readonly cooldownMs?: number | undefined;
  readonly maxTotalPiecesBudget?: number | undefined;
}

export interface NormalizedImpactFractureConfig {
  readonly enabled: boolean;
  readonly glassMinImpulse: number;
  readonly solidMinImpulse: number;
  readonly minClosingSpeed: number;
  readonly maxAutoFractureLevel: number;
  readonly maxConcurrentJobs: number;
  readonly maxTriggersPerSecond: number;
  readonly cooldownMs: number;
  readonly maxTotalPiecesBudget: number;
}

export const DEFAULT_IMPACT_FRACTURE_CONFIG: NormalizedImpactFractureConfig = Object.freeze({
  enabled: true,
  glassMinImpulse: 3.2,
  solidMinImpulse: 12.0,
  minClosingSpeed: 4.5,
  maxAutoFractureLevel: 2,
  maxConcurrentJobs: 3,
  maxTriggersPerSecond: 8,
  cooldownMs: 280,
  maxTotalPiecesBudget: 1200,
});

const VALID_FIELD_KINDS = new Set<PhysicsFieldKind>(['radialBlast', 'vortex', 'wind', 'gravityWell']);
const VALID_FALLOFFS = new Set<PhysicsFieldFalloff>(['none', 'linear', 'quadratic', 'smoothstep']);
const VALID_SPACES = new Set<PhysicsFieldCenterSpace>(['sim', 'ecef', 'anchorRelative']);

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

function _normalizeAxis(v: RbVec3): RbVec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-6) {
    return [0, 0, 1];
  }
  const inv = 1 / len;
  return [v[0] * inv, v[1] * inv, v[2] * inv];
}

/** Validate and normalize a PhysicsFieldOptions descriptor at API / Worker ingress. */
export function readPhysicsFieldDesc(value: unknown): NormalizedPhysicsFieldDesc {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('PhysicsFieldOptions must be a plain object.');
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'number' || !Number.isSafeInteger(raw.id) || raw.id < 1) {
    throw new RangeError('PhysicsFieldOptions.id must be a positive safe integer.');
  }
  if (typeof raw.kind !== 'string' || !VALID_FIELD_KINDS.has(raw.kind as PhysicsFieldKind)) {
    throw new TypeError(`Unsupported physics field kind: ${String(raw.kind)}.`);
  }
  const kind = raw.kind as PhysicsFieldKind;
  const center = _readVec3(raw.center, 'center');
  const centerSpace: PhysicsFieldCenterSpace =
    raw.centerSpace === undefined ? 'anchorRelative' : (raw.centerSpace as PhysicsFieldCenterSpace);
  if (typeof centerSpace !== 'string' || !VALID_SPACES.has(centerSpace)) {
    throw new TypeError(`Unsupported physics field centerSpace: ${String(raw.centerSpace)}.`);
  }
  const axis = raw.axis === undefined ? ([0, 0, 1] as RbVec3) : _normalizeAxis(_readVec3(raw.axis, 'axis'));
  const radius = _readFinite(raw.radius, 0.25, 10_000, 'radius');
  const height =
    raw.height === undefined ? Math.max(radius * 4, 200) : _readFinite(raw.height, 0.5, 20_000, 'height');
  const strength = _readFinite(raw.strength, -5_000, 5_000, 'strength');
  const upwardLift =
    raw.upwardLift === undefined ? 0 : _readFinite(raw.upwardLift, -2_000, 2_000, 'upwardLift');
  const inwardPull =
    raw.inwardPull === undefined ? 0 : _readFinite(raw.inwardPull, -2_000, 2_000, 'inwardPull');
  const turbulence = raw.turbulence === undefined ? 0 : _readFinite(raw.turbulence, 0, 1_000, 'turbulence');
  const angularStrength =
    raw.angularStrength === undefined ? 0.35 : _readFinite(raw.angularStrength, 0, 50, 'angularStrength');
  const falloff: PhysicsFieldFalloff =
    raw.falloff === undefined ? 'smoothstep' : (raw.falloff as PhysicsFieldFalloff);
  if (typeof falloff !== 'string' || !VALID_FALLOFFS.has(falloff)) {
    throw new TypeError(`Unsupported physics field falloff: ${String(raw.falloff)}.`);
  }
  const durationSeconds =
    raw.durationSeconds === undefined ? 0 : _readFinite(raw.durationSeconds, 0, 3600, 'durationSeconds');
  const oneShot = raw.oneShot === undefined ? kind === 'radialBlast' : Boolean(raw.oneShot);

  return {
    id: raw.id,
    kind,
    center,
    centerSpace,
    axis,
    radius,
    height,
    strength,
    upwardLift,
    inwardPull,
    turbulence,
    angularStrength,
    falloff,
    durationSeconds,
    oneShot,
  };
}

/** Validate and normalize impact-driven automatic secondary fracture configuration. */
export function readImpactFractureConfig(value: unknown): NormalizedImpactFractureConfig {
  if (value === undefined || value === null) {
    return DEFAULT_IMPACT_FRACTURE_CONFIG;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('ImpactFractureOptions must be a plain object.');
  }
  const raw = value as Record<string, unknown>;
  const enabled = raw.enabled === undefined ? DEFAULT_IMPACT_FRACTURE_CONFIG.enabled : Boolean(raw.enabled);
  const glassMinImpulse =
    raw.glassMinImpulse === undefined
      ? DEFAULT_IMPACT_FRACTURE_CONFIG.glassMinImpulse
      : _readFinite(raw.glassMinImpulse, 0.05, 5_000, 'glassMinImpulse');
  const solidMinImpulse =
    raw.solidMinImpulse === undefined
      ? DEFAULT_IMPACT_FRACTURE_CONFIG.solidMinImpulse
      : _readFinite(raw.solidMinImpulse, 0.05, 50_000, 'solidMinImpulse');
  const minClosingSpeed =
    raw.minClosingSpeed === undefined
      ? DEFAULT_IMPACT_FRACTURE_CONFIG.minClosingSpeed
      : _readFinite(raw.minClosingSpeed, 0.1, 500, 'minClosingSpeed');
  const maxAutoFractureLevel =
    raw.maxAutoFractureLevel === undefined
      ? DEFAULT_IMPACT_FRACTURE_CONFIG.maxAutoFractureLevel
      : Math.round(_readFinite(raw.maxAutoFractureLevel, 1, 4, 'maxAutoFractureLevel'));
  const maxConcurrentJobs =
    raw.maxConcurrentJobs === undefined
      ? DEFAULT_IMPACT_FRACTURE_CONFIG.maxConcurrentJobs
      : Math.round(_readFinite(raw.maxConcurrentJobs, 1, 16, 'maxConcurrentJobs'));
  const maxTriggersPerSecond =
    raw.maxTriggersPerSecond === undefined
      ? DEFAULT_IMPACT_FRACTURE_CONFIG.maxTriggersPerSecond
      : Math.round(_readFinite(raw.maxTriggersPerSecond, 1, 60, 'maxTriggersPerSecond'));
  const cooldownMs =
    raw.cooldownMs === undefined
      ? DEFAULT_IMPACT_FRACTURE_CONFIG.cooldownMs
      : _readFinite(raw.cooldownMs, 0, 10_000, 'cooldownMs');
  const maxTotalPiecesBudget =
    raw.maxTotalPiecesBudget === undefined
      ? DEFAULT_IMPACT_FRACTURE_CONFIG.maxTotalPiecesBudget
      : Math.round(_readFinite(raw.maxTotalPiecesBudget, 32, 4096, 'maxTotalPiecesBudget'));

  return {
    enabled,
    glassMinImpulse,
    solidMinImpulse,
    minClosingSpeed,
    maxAutoFractureLevel,
    maxConcurrentJobs,
    maxTriggersPerSecond,
    cooldownMs,
    maxTotalPiecesBudget,
  };
}
