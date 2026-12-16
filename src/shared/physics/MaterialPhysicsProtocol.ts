import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  RIGID_BODY_PHYSICS_DOMAIN,
  isValidDestructionMaterialId,
  readDestructionMaterialDefinition,
  type DestructionMaterialBindingRule,
  type DestructionMaterialDefinition,
  type DestructionMaterialId,
  type DestructionMaterialOverrides,
  type DestructionMaterialPatch,
  type DestructionMaterialProperties,
  type DestructionMaterialSnapshot,
  type MaterialPhysicsDomain,
} from '../destruction/DestructionMaterialProtocol.js';

export { RIGID_BODY_PHYSICS_DOMAIN, type MaterialPhysicsDomain };

const DOMAIN_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;

/** Test whether a string is a valid physical simulation domain identifier (e.g. `'rigidBody'`, `'fluid'`, `'cloth'`). */
export function isValidMaterialPhysicsDomain(value: unknown): value is MaterialPhysicsDomain {
  return typeof value === 'string' && DOMAIN_PATTERN.test(value);
}

/** Rigid-body / destruction physical material types (strictly separated from PBR rendering materials). */
export type RigidBodyMaterialPhysicsProperties = DestructionMaterialProperties;
export type RigidBodyMaterialPhysicsOverrides = DestructionMaterialOverrides;
export type RigidBodyMaterialPhysicsDefinition = DestructionMaterialDefinition & {
  readonly domain: 'rigidBody';
};
export type RigidBodyMaterialPhysicsPatch = DestructionMaterialPatch;
export type RigidBodyMaterialPhysicsSnapshot = DestructionMaterialSnapshot;

/** Generic physical material definition registered under an explicit simulation domain (no core inheritance). */
export interface MaterialPhysicsDefinition<
  TProps extends Record<string, unknown> = Record<string, unknown>,
  TOverrides extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id: DestructionMaterialId;
  /** Required target physical domain identifier (e.g. `'rigidBody'`, `'fluid'`, `'cloth'`). */
  readonly domain: MaterialPhysicsDomain;
  readonly label?: string | undefined;
  readonly properties: Readonly<TProps>;
  readonly overrides?: Readonly<TOverrides> | undefined;
  readonly fallbackInteriorRgba?: readonly [number, number, number, number] | undefined;
}

/** Partial patch accepted by `update()` on any registered domain material. */
export interface MaterialPhysicsPatch<
  TProps extends Record<string, unknown> = Record<string, unknown>,
  TOverrides extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly label?: string | undefined;
  readonly properties?: Partial<TProps> | undefined;
  readonly overrides?: Readonly<TOverrides> | undefined;
  readonly fallbackInteriorRgba?: readonly [number, number, number, number] | undefined;
}

/** Immutable snapshot of any registered physical material across any domain. */
export interface MaterialPhysicsSnapshot<
  TProps extends Record<string, unknown> = Record<string, unknown>,
  TOverrides extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id: DestructionMaterialId;
  readonly domain: MaterialPhysicsDomain;
  readonly label: string;
  readonly builtin: boolean;
  readonly revision: number;
  readonly slot: number;
  readonly properties: Readonly<TProps>;
  readonly overrides: Readonly<TOverrides>;
  readonly fallbackInteriorRgba?: readonly [number, number, number, number] | undefined;
}

/** Built-in preset contributed when an external or internal module calls `registerDomain(...)`. */
export interface MaterialPhysicsDomainPreset<
  TProps extends Record<string, unknown> = Record<string, unknown>,
  TOverrides extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id: DestructionMaterialId;
  readonly label?: string | undefined;
  readonly properties: Readonly<TProps>;
  readonly overrides?: Readonly<TOverrides> | undefined;
}

/** Authoritative domain snapshot delivered to an external module's `onSync` callback whenever its materials/bindings change. */
export interface MaterialPhysicsDomainSyncState<
  TProps extends Record<string, unknown> = Record<string, unknown>,
  TOverrides extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly domain: MaterialPhysicsDomain;
  readonly revision: number;
  readonly materials: readonly MaterialPhysicsSnapshot<TProps, TOverrides>[];
  readonly bindings: readonly DestructionMaterialBindingRule[];
}

/**
 * Plug-in physical domain registration descriptor passed to `viewer.scene.materialPhysics.registerDomain(...)`.
 * External solvers (e.g. `'fluid'`, `'cloth'`, `'granular'`) register their own validator, presets, and sync sink here.
 */
export interface MaterialPhysicsDomainRegistration<
  TProps extends Record<string, unknown> = Record<string, unknown>,
  TOverrides extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly domain: MaterialPhysicsDomain;
  readonly label?: string | undefined;
  readonly validateProperties: (raw: unknown) => Readonly<TProps>;
  readonly validatePropertiesPatch?: ((raw: unknown, current: Readonly<TProps>) => Readonly<TProps>) | undefined;
  readonly validateOverrides?: ((raw: unknown) => Readonly<TOverrides>) | undefined;
  readonly presets?: readonly MaterialPhysicsDomainPreset<TProps, TOverrides>[] | undefined;
  readonly onSync?: ((state: MaterialPhysicsDomainSyncState<TProps, TOverrides>) => Promise<void> | void) | undefined;
}

/** Metadata summary of a registered physical domain. */
export interface MaterialPhysicsDomainInfo {
  readonly domain: MaterialPhysicsDomain;
  readonly label: string;
  readonly builtin: boolean;
  readonly materialCount: number;
}

/** Domain-scoped registration & query handle returned by `registerDomain(...)` and `materialPhysics.domain(name)`. */
export interface MaterialPhysicsDomainHandle<
  TProps extends Record<string, unknown> = Record<string, unknown>,
  TOverrides extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly domain: MaterialPhysicsDomain;
  list(): readonly MaterialPhysicsSnapshot<TProps, TOverrides>[];
  get(id: DestructionMaterialId): MaterialPhysicsSnapshot<TProps, TOverrides> | undefined;
  has(id: DestructionMaterialId): boolean;
  register(
    definition: Omit<MaterialPhysicsDefinition<TProps, TOverrides>, 'domain'>,
    options?: { readonly overwrite?: boolean | undefined }
  ): Promise<MaterialPhysicsSnapshot<TProps, TOverrides>>;
  update(
    id: DestructionMaterialId,
    patch: MaterialPhysicsPatch<TProps, TOverrides>
  ): Promise<MaterialPhysicsSnapshot<TProps, TOverrides>>;
  remove(id: DestructionMaterialId): Promise<boolean>;
  reset(id?: DestructionMaterialId): Promise<void>;
  setClassDefault(
    materialClass: 'translucent' | 'opaque',
    material: MaterialPhysicsRef | null
  ): Promise<void>;
  getClassDefault(materialClass: 'translucent' | 'opaque'): DestructionMaterialId | undefined;
}

export interface MaterialPhysicsListFilter {
  /** Filter registered physical materials by simulation domain (e.g. `'rigidBody'`, `'fluid'`). */
  readonly domain?: MaterialPhysicsDomain | undefined;
}

/**
 * Inline physical material specification attached directly to a model/feature without pre-registering a global ID.
 * Requires an explicit `domain` (no implicit inheritance; external modules compose parameters directly).
 */
export interface InlineMaterialPhysics {
  /** Required target physical domain identifier (e.g. `'rigidBody'`, `'fluid'`). */
  readonly domain: MaterialPhysicsDomain;
  readonly label?: string | undefined;
  /** Domain-specific complete physical properties (for `'rigidBody'`, may alternatively be passed directly at top level). */
  readonly properties?: Record<string, unknown> | undefined;
  readonly overrides?: Record<string, unknown> | undefined;
  readonly fallbackInteriorRgba?: readonly [number, number, number, number] | undefined;
  readonly [key: string]: unknown;
}

/** Reference to either a globally registered physical material ID (e.g. `'glass'`, `'water'`) or an inline domain-tagged parameter object. */
export type MaterialPhysicsRef = DestructionMaterialId | InlineMaterialPhysics;

/**
 * Model-level physical material assignment for `models.add({ materialPhysics })` and `model.setMaterialPhysics(...)`:
 * - A registered/built-in material ID string (e.g. `'reinforcedConcrete'`, `'glass'`, `'water'`)
 * - An inline domain-tagged parameter object (`{ domain: 'rigidBody', properties: { ... } }` or `{ domain: 'fluid', properties: { ... } }`)
 * - A split material-class map (`{ translucent: 'temperedGlass', opaque: 'reinforcedConcrete', default?: ... }`)
 */
export type ModelMaterialPhysicsAssignment =
  | MaterialPhysicsRef
  | {
      readonly translucent?: MaterialPhysicsRef | undefined;
      readonly opaque?: MaterialPhysicsRef | undefined;
      readonly default?: MaterialPhysicsRef | undefined;
    };

/** Component- or feature-level physical material entry for `model.setFeatureMaterialPhysics(...)`. */
export type ModelFeatureMaterialPhysicsEntry =
  | { readonly component: number; readonly materialPhysics: MaterialPhysicsRef | null }
  | { readonly featureId: number | bigint; readonly materialPhysics: MaterialPhysicsRef | null };

/** Synchronously readable summary of physical materials bound to one `ModelHandle` in a given domain. */
export interface ModelMaterialPhysicsSnapshot {
  readonly modelId: number;
  readonly domain: MaterialPhysicsDomain;
  /** All physical domains currently active on this model. */
  readonly domains: readonly MaterialPhysicsDomain[];
  readonly defaultMaterial: MaterialPhysicsSnapshot | undefined;
  readonly translucentMaterial: MaterialPhysicsSnapshot | undefined;
  readonly opaqueMaterial: MaterialPhysicsSnapshot | undefined;
  readonly featureRuleCount: number;
}

/** Normalized single physical material reference. */
export type NormalizedMaterialPhysicsRef =
  | { readonly kind: 'id'; readonly id: DestructionMaterialId }
  | {
      readonly kind: 'inline';
      readonly domain: MaterialPhysicsDomain;
      readonly label?: string | undefined;
      readonly rawProperties: unknown;
      readonly rawOverrides?: unknown;
      readonly fallbackInteriorRgba?: readonly [number, number, number, number] | undefined;
    };

/** Normalized model-level physical material assignment. */
export interface NormalizedModelMaterialPhysicsAssignment {
  readonly defaultRef?: NormalizedMaterialPhysicsRef | undefined;
  readonly translucentRef?: NormalizedMaterialPhysicsRef | undefined;
  readonly opaqueRef?: NormalizedMaterialPhysicsRef | undefined;
}

/** Normalized component/feature physical material entry. */
export type NormalizedModelFeatureMaterialPhysicsEntry =
  | { readonly kind: 'component'; readonly component: number; readonly ref: NormalizedMaterialPhysicsRef | null }
  | {
      readonly kind: 'feature';
      readonly featureId: number | bigint;
      readonly ref: NormalizedMaterialPhysicsRef | null;
    };

const CLASS_MAP_FIELDS = new Set(['translucent', 'opaque', 'default']);
const FEATURE_ENTRY_FIELDS = new Set(['component', 'featureId', 'materialPhysics']);
const INLINE_META_KEYS = new Set(['domain', 'label', 'properties', 'overrides', 'fallbackInteriorRgba']);
const RIGID_PROP_KEYS = [
  'density',
  'strength',
  'brittleness',
  'restitution',
  'friction',
  'fractureType',
] as const;

const PLACEHOLDER_INLINE_ID = 'inlineValidationPlaceholder';

/** Validate a single `MaterialPhysicsRef` (registered ID string or inline domain-tagged parameter object). */
export function readMaterialPhysicsRef(
  value: unknown,
  label = 'materialPhysics'
): NormalizedMaterialPhysicsRef {
  if (typeof value === 'string') {
    if (!isValidDestructionMaterialId(value)) {
      throw new TypeError(`${label} must be a valid physical material identifier.`);
    }
    return Object.freeze({ kind: 'id', id: value });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a registered material ID string or an inline { domain, properties } object.`);
  }
  const rec = value as Record<string, unknown>;
  if ('extends' in rec && rec.extends !== undefined) {
    throw new TypeError(
      `${label}.extends is not supported in core MaterialPhysics; compose parameter objects in your external module instead.`
    );
  }
  if (!isValidMaterialPhysicsDomain(rec.domain)) {
    throw new TypeError(
      `${label}.domain is required for inline physical materials (e.g. 'rigidBody' or a registered custom domain).`
    );
  }
  const domain = rec.domain;
  let parsedLabel: string | undefined;
  if (rec.label !== undefined) {
    if (typeof rec.label !== 'string' || rec.label.trim().length === 0 || rec.label.length > 96) {
      throw new TypeError(`${label}.label must be a non-empty string up to 96 characters.`);
    }
    parsedLabel = rec.label.trim();
  }

  let rawProperties: unknown;
  if (rec.properties !== undefined) {
    if (typeof rec.properties !== 'object' || rec.properties === null || Array.isArray(rec.properties)) {
      throw new TypeError(`${label}.properties must be a plain object.`);
    }
    rawProperties = { ...(rec.properties as Record<string, unknown>) };
  }
  // Allow ergonomic top-level property fields alongside `domain` (e.g. `{ domain: 'rigidBody', density, strength, ... }`).
  const topLevelExtras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!INLINE_META_KEYS.has(k) && v !== undefined) {
      topLevelExtras[k] = v;
    }
  }
  if (Object.keys(topLevelExtras).length > 0) {
    rawProperties =
      rawProperties !== undefined
        ? { ...(rawProperties as Record<string, unknown>), ...topLevelExtras }
        : topLevelExtras;
  }

  // Eagerly validate built-in rigidBody inline objects at ingress; external domains validate via their registered domain validator.
  if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
    const def = readDestructionMaterialDefinition({
      id: PLACEHOLDER_INLINE_ID,
      domain: RIGID_BODY_PHYSICS_DOMAIN,
      ...(parsedLabel === undefined ? {} : { label: parsedLabel }),
      properties: rawProperties,
      ...(rec.overrides === undefined ? {} : { overrides: rec.overrides }),
      ...(rec.fallbackInteriorRgba === undefined ? {} : { fallbackInteriorRgba: rec.fallbackInteriorRgba }),
    });
    return Object.freeze({
      kind: 'inline',
      domain: RIGID_BODY_PHYSICS_DOMAIN,
      ...(def.label === undefined ? {} : { label: def.label }),
      rawProperties: def.properties,
      ...(def.overrides === undefined ? {} : { rawOverrides: def.overrides }),
      ...(def.fallbackInteriorRgba === undefined ? {} : { fallbackInteriorRgba: def.fallbackInteriorRgba }),
    });
  }

  return Object.freeze({
    kind: 'inline',
    domain,
    ...(parsedLabel === undefined ? {} : { label: parsedLabel }),
    rawProperties,
    ...(rec.overrides === undefined ? {} : { rawOverrides: rec.overrides }),
  });
}

/** Validate a model-level `ModelMaterialPhysicsAssignment` at the public API boundary. */
export function readModelMaterialPhysicsAssignment(
  value: unknown,
  label = 'materialPhysics'
): NormalizedModelMaterialPhysicsAssignment {
  if (typeof value === 'string') {
    return Object.freeze({ defaultRef: readMaterialPhysicsRef(value, label) });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a physical material ID, inline { domain, properties } object, or class map.`);
  }
  const rec = value as Record<string, unknown>;
  const hasClassKeys =
    rec.translucent !== undefined || rec.opaque !== undefined || rec.default !== undefined;
  const hasDomainOrPropKeys =
    rec.domain !== undefined ||
    rec.properties !== undefined ||
    'extends' in rec ||
    RIGID_PROP_KEYS.some((k) => rec[k] !== undefined);
  if (hasClassKeys && hasDomainOrPropKeys) {
    throw new TypeError(
      `${label} cannot mix class-map fields (translucent/opaque/default) with inline material properties in the same object.`
    );
  }
  if (hasClassKeys) {
    const raw = captureResourceFields(value, CLASS_MAP_FIELDS, label);
    const out: {
      defaultRef?: NormalizedMaterialPhysicsRef;
      translucentRef?: NormalizedMaterialPhysicsRef;
      opaqueRef?: NormalizedMaterialPhysicsRef;
    } = {};
    if (raw.default !== undefined) {
      out.defaultRef = readMaterialPhysicsRef(raw.default, `${label}.default`);
    }
    if (raw.translucent !== undefined) {
      out.translucentRef = readMaterialPhysicsRef(raw.translucent, `${label}.translucent`);
    }
    if (raw.opaque !== undefined) {
      out.opaqueRef = readMaterialPhysicsRef(raw.opaque, `${label}.opaque`);
    }
    if (out.defaultRef === undefined && out.translucentRef === undefined && out.opaqueRef === undefined) {
      throw new TypeError(`${label} must specify at least one material reference.`);
    }
    return Object.freeze(out);
  }
  return Object.freeze({ defaultRef: readMaterialPhysicsRef(value, label) });
}

/** Validate batch component/feature physical material entries for `model.setFeatureMaterialPhysics(...)`. */
export function readModelFeatureMaterialPhysicsEntries(
  value: unknown
): readonly NormalizedModelFeatureMaterialPhysicsEntry[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('Feature materialPhysics entries must be a non-empty array.');
  }
  const out: NormalizedModelFeatureMaterialPhysicsEntry[] = [];
  for (let i = 0; i < value.length; i++) {
    const raw = captureResourceFields(value[i], FEATURE_ENTRY_FIELDS, `entries[${i}]`);
    const hasComp = raw.component !== undefined;
    const hasFeat = raw.featureId !== undefined;
    if (hasComp === hasFeat) {
      throw new TypeError(`entries[${i}] must specify exactly one of component or featureId.`);
    }
    const ref =
      raw.materialPhysics === null
        ? null
        : readMaterialPhysicsRef(raw.materialPhysics, `entries[${i}].materialPhysics`);
    if (hasComp) {
      if (typeof raw.component !== 'number' || !Number.isSafeInteger(raw.component) || raw.component < 0) {
        throw new RangeError(`entries[${i}].component must be a non-negative safe integer.`);
      }
      out.push(Object.freeze({ kind: 'component', component: raw.component, ref }));
    } else {
      const fid = raw.featureId;
      if (typeof fid === 'bigint') {
        if (fid < 0n || fid > 0xffffffffffffffffn) {
          throw new RangeError(`entries[${i}].featureId bigint must be in uint64 range.`);
        }
        out.push(Object.freeze({ kind: 'feature', featureId: fid, ref }));
      } else if (typeof fid === 'number' && Number.isSafeInteger(fid) && fid >= 0) {
        out.push(Object.freeze({ kind: 'feature', featureId: fid, ref }));
      } else {
        throw new RangeError(`entries[${i}].featureId must be a non-negative safe integer or uint64 bigint.`);
      }
    }
  }
  return Object.freeze(out);
}
