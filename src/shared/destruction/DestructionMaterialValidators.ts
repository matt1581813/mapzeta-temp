import { captureResourceFields } from '../data/ResourceRequest.js';
import type { ResolvedFracturePattern } from '../protocol/FeatureFractureProtocol.js';
import {
  freezeDestructionMaterialSnapshot,
  GPU_DESTRUCTION_MATERIAL_MAX_SLOTS,
  isValidDestructionMaterialId,
  VALID_DESTRUCTION_FRACTURE_TYPES,
  type DestructionFractureType,
  type DestructionMaterialBindingRule,
  type DestructionMaterialBindingTarget,
  type DestructionMaterialDefinition,
  type DestructionMaterialOverrides,
  type DestructionMaterialPatch,
  type DestructionMaterialProfileJson,
  type DestructionMaterialProperties,
  type DestructionMaterialSnapshot,
  type DestructionMaterialSyncPayload,
  type ResolvedSliceMaterialParams,
  type SerializedDestructionMaterialBindingRule,
} from './DestructionMaterialCatalog.js';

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
const SYNC_FIELDS = new Set(['revision', 'materials', 'bindings']);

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
      !VALID_DESTRUCTION_FRACTURE_TYPES.has(raw.fractureType as DestructionFractureType)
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
      freezeDestructionMaterialSnapshot(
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
  if (!VALID_DESTRUCTION_FRACTURE_TYPES.has(fractureType)) {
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
