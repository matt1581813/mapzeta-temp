import {
  RIGID_BODY_PHYSICS_DOMAIN,
  isValidDestructionMaterialId,
  type DestructionMaterialBindingRule,
  type DestructionMaterialBindingTarget,
  type DestructionMaterialId,
} from '../../shared/destruction/DestructionMaterialProtocol.js';
import {
  isValidMaterialPhysicsDomain,
  type MaterialPhysicsDefinition,
  type MaterialPhysicsDomain,
  type MaterialPhysicsDomainRegistration,
  type MaterialPhysicsDomainSyncState,
  type MaterialPhysicsPatch,
  type MaterialPhysicsSnapshot,
} from '../../shared/physics/MaterialPhysicsProtocol.js';

function _hashKeyHex(text: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function makeModelInlineId(
  domain: string,
  modelId: number,
  suffix: string
): DestructionMaterialId {
  const domPrefix = domain === RIGID_BODY_PHYSICS_DOMAIN ? 'rb' : _hashKeyHex(domain).slice(0, 6);
  const raw = `mp_${domPrefix}_m${modelId}_${suffix}`;
  if (raw.length <= 64) {
    return raw;
  }
  return `mp_${domPrefix}_m${modelId}_h${_hashKeyHex(suffix)}`;
}

export function makeClassInlineId(
  domain: string,
  materialClass: 'translucent' | 'opaque'
): DestructionMaterialId {
  const domPrefix = domain === RIGID_BODY_PHYSICS_DOMAIN ? 'rb' : _hashKeyHex(domain).slice(0, 6);
  return `mp_${domPrefix}_cls_${materialClass}`;
}

export function bindingKey(target: DestructionMaterialBindingTarget): string {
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

export interface CustomDomainRuntime {
  readonly domain: MaterialPhysicsDomain;
  readonly label: string;
  readonly validateProperties: (raw: unknown) => Readonly<Record<string, unknown>>;
  readonly validatePropertiesPatch?:
    | ((raw: unknown, current: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>)
    | undefined;
  readonly validateOverrides?: ((raw: unknown) => Readonly<Record<string, unknown>>) | undefined;
  readonly onSync?:
    | ((state: MaterialPhysicsDomainSyncState<Record<string, unknown>, Record<string, unknown>>) => Promise<void> | void)
    | undefined;
  readonly presets: Map<string, MaterialPhysicsSnapshot>;
  readonly materials: Map<string, MaterialPhysicsSnapshot>;
  readonly bindings: Map<string, DestructionMaterialBindingRule>;
  revision: number;
  nextSlot: number;
}

export function validateDomainRegistrationInput<
  TProps extends Record<string, unknown>,
  TOverrides extends Record<string, unknown>,
>(
  registration: MaterialPhysicsDomainRegistration<TProps, TOverrides>,
  existingDomains: ReadonlyMap<string, CustomDomainRuntime>
): { readonly domain: MaterialPhysicsDomain; readonly label: string } {
  if (typeof registration !== 'object' || registration === null || Array.isArray(registration)) {
    throw new TypeError('Domain registration must be an object.');
  }
  const domain = registration.domain;
  if (!isValidMaterialPhysicsDomain(domain)) {
    throw new TypeError(
      `Invalid physical domain name: ${String(domain)}. Expected 1..48 alphanumeric/underscore/hyphen characters starting with a letter.`
    );
  }
  if (domain === RIGID_BODY_PHYSICS_DOMAIN || existingDomains.has(domain)) {
    throw new Error(`Physical material domain '${domain}' is already registered.`);
  }
  if (typeof registration.validateProperties !== 'function') {
    throw new TypeError(`Domain '${domain}' requires a validateProperties(raw) function.`);
  }
  if (
    registration.validatePropertiesPatch !== undefined &&
    typeof registration.validatePropertiesPatch !== 'function'
  ) {
    throw new TypeError(`Domain '${domain}' validatePropertiesPatch must be a function when provided.`);
  }
  if (registration.validateOverrides !== undefined && typeof registration.validateOverrides !== 'function') {
    throw new TypeError(`Domain '${domain}' validateOverrides must be a function when provided.`);
  }
  if (registration.onSync !== undefined && typeof registration.onSync !== 'function') {
    throw new TypeError(`Domain '${domain}' onSync must be a function when provided.`);
  }

  const label =
    typeof registration.label === 'string' && registration.label.trim().length > 0
      ? registration.label.trim()
      : domain;
  return { domain, label };
}

export function createCustomDomainRuntime<
  TProps extends Record<string, unknown>,
  TOverrides extends Record<string, unknown>,
>(
  registration: MaterialPhysicsDomainRegistration<TProps, TOverrides>,
  domain: MaterialPhysicsDomain,
  label: string,
  idToDomain: ReadonlyMap<string, MaterialPhysicsDomain>
): { readonly runtime: CustomDomainRuntime; readonly stagedIds: readonly string[] } {
  const runtime: CustomDomainRuntime = {
    domain,
    label,
    validateProperties: registration.validateProperties as (raw: unknown) => Readonly<Record<string, unknown>>,
    validatePropertiesPatch: registration.validatePropertiesPatch as
      | ((raw: unknown, current: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>)
      | undefined,
    validateOverrides: registration.validateOverrides as
      | ((raw: unknown) => Readonly<Record<string, unknown>>)
      | undefined,
    onSync: registration.onSync as
      | ((state: MaterialPhysicsDomainSyncState<Record<string, unknown>, Record<string, unknown>>) => Promise<void> | void)
      | undefined,
    presets: new Map(),
    materials: new Map(),
    bindings: new Map(),
    revision: 1,
    nextSlot: 0,
  };

  const stagedIds: string[] = [];
  if (registration.presets !== undefined) {
    if (!Array.isArray(registration.presets)) {
      throw new TypeError(`Domain '${domain}' presets must be an array.`);
    }
    for (let i = 0; i < registration.presets.length; i++) {
      const p = registration.presets[i]!;
      if (!isValidDestructionMaterialId(p.id)) {
        throw new TypeError(`Domain '${domain}' preset[${i}].id '${String(p.id)}' is invalid.`);
      }
      if (idToDomain.has(p.id) || runtime.materials.has(p.id)) {
        throw new Error(`Preset material id '${p.id}' conflicts with an existing material.`);
      }
      const props = Object.freeze({ ...runtime.validateProperties(p.properties) });
      const overrides = Object.freeze(
        p.overrides !== undefined && runtime.validateOverrides !== undefined
          ? { ...runtime.validateOverrides(p.overrides) }
          : {}
      );
      const snap: MaterialPhysicsSnapshot = Object.freeze({
        id: p.id,
        domain,
        label: typeof p.label === 'string' && p.label.trim().length > 0 ? p.label.trim() : p.id,
        builtin: true,
        revision: 1,
        slot: runtime.nextSlot++,
        properties: props,
        overrides,
      });
      runtime.presets.set(snap.id, snap);
      runtime.materials.set(snap.id, snap);
      stagedIds.push(snap.id);
    }
  }
  return { runtime, stagedIds };
}

export function registerInCustomDomain(
  rt: CustomDomainRuntime,
  definition: MaterialPhysicsDefinition,
  idToDomain: Map<string, MaterialPhysicsDomain>,
  options?: { readonly overwrite?: boolean | undefined }
): MaterialPhysicsSnapshot {
  if (!isValidDestructionMaterialId(definition.id)) {
    throw new TypeError(`Invalid material id: ${String(definition.id)}.`);
  }
  const existingOwner = idToDomain.get(definition.id);
  if (existingOwner !== undefined && existingOwner !== rt.domain) {
    throw new Error(
      `Material id '${definition.id}' is already registered under domain '${existingOwner}'.`
    );
  }
  const existing = rt.materials.get(definition.id);
  if (existing !== undefined) {
    if (existing.builtin) {
      throw new Error(
        `Cannot register over built-in preset '${definition.id}' in domain '${rt.domain}'; use update() instead.`
      );
    }
    if (!options?.overwrite) {
      throw new Error(
        `Material '${definition.id}' is already registered in domain '${rt.domain}' (pass { overwrite: true } to replace).`
      );
    }
  }
  const props = Object.freeze({ ...rt.validateProperties(definition.properties) });
  const overrides = Object.freeze(
    definition.overrides !== undefined && rt.validateOverrides !== undefined
      ? { ...rt.validateOverrides(definition.overrides) }
      : {}
  );
  const label =
    definition.label !== undefined
      ? typeof definition.label === 'string' &&
        definition.label.trim().length > 0 &&
        definition.label.length <= 96
        ? definition.label.trim()
        : (() => {
            throw new TypeError('definition.label must be a non-empty string up to 96 characters.');
          })()
      : definition.id;
  const slot = existing !== undefined ? existing.slot : rt.nextSlot++;
  const snap: MaterialPhysicsSnapshot = Object.freeze({
    id: definition.id,
    domain: rt.domain,
    label,
    builtin: false,
    revision: ++rt.revision,
    slot,
    properties: props,
    overrides,
  });
  rt.materials.set(snap.id, snap);
  idToDomain.set(snap.id, rt.domain);
  return snap;
}

export function updateInCustomDomain(
  rt: CustomDomainRuntime,
  id: DestructionMaterialId,
  patch: unknown
): MaterialPhysicsSnapshot {
  const existing = rt.materials.get(id);
  if (existing === undefined) {
    throw new RangeError(`Physical material '${id}' is not registered in domain '${rt.domain}'.`);
  }
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new TypeError('Physical material patch must be an object.');
  }
  const p = patch as MaterialPhysicsPatch;
  const nextLabel =
    p.label !== undefined
      ? typeof p.label === 'string' && p.label.trim().length > 0 && p.label.length <= 96
        ? p.label.trim()
        : (() => {
            throw new TypeError('patch.label must be a non-empty string up to 96 characters.');
          })()
      : existing.label;
  let nextProps = existing.properties;
  if (p.properties !== undefined) {
    nextProps = Object.freeze(
      rt.validatePropertiesPatch !== undefined
        ? { ...rt.validatePropertiesPatch(p.properties, existing.properties) }
        : { ...rt.validateProperties({ ...existing.properties, ...p.properties }) }
    );
  }
  const nextOverrides =
    p.overrides !== undefined
      ? Object.freeze(
          rt.validateOverrides !== undefined
            ? { ...rt.validateOverrides(p.overrides) }
            : { ...existing.overrides, ...p.overrides }
        )
      : existing.overrides;
  const nextRev = ++rt.revision;
  const snap: MaterialPhysicsSnapshot = Object.freeze({
    ...existing,
    label: nextLabel,
    revision: nextRev,
    properties: nextProps,
    overrides: nextOverrides,
  });
  rt.materials.set(id, snap);
  return snap;
}

export function removeInCustomDomain(
  rt: CustomDomainRuntime,
  id: DestructionMaterialId,
  idToDomain: Map<string, MaterialPhysicsDomain>,
  inlineIds: Map<string, MaterialPhysicsDomain>
): boolean {
  const existing = rt.materials.get(id);
  if (existing === undefined) {
    return false;
  }
  if (existing.builtin) {
    throw new Error(
      `Built-in material '${id}' in domain '${rt.domain}' cannot be removed; use reset('${id}') instead.`
    );
  }
  rt.materials.delete(id);
  idToDomain.delete(id);
  inlineIds.delete(id);
  for (const [k, rule] of rt.bindings.entries()) {
    if (rule.materialId === id) {
      rt.bindings.delete(k);
    }
  }
  rt.revision++;
  return true;
}

export function resetCustomDomain(
  rt: CustomDomainRuntime,
  idToDomain: Map<string, MaterialPhysicsDomain>,
  id?: DestructionMaterialId
): void {
  if (id !== undefined) {
    const preset = rt.presets.get(id);
    if (preset === undefined) {
      throw new RangeError(`Material '${id}' is not a built-in preset in domain '${rt.domain}'.`);
    }
    rt.materials.set(id, Object.freeze({ ...preset, revision: ++rt.revision }));
    return;
  }
  for (const matId of rt.materials.keys()) {
    if (idToDomain.get(matId) === rt.domain) {
      idToDomain.delete(matId);
    }
  }
  rt.materials.clear();
  rt.bindings.clear();
  for (const preset of rt.presets.values()) {
    rt.materials.set(preset.id, preset);
    idToDomain.set(preset.id, rt.domain);
  }
  rt.revision++;
}

export function clearCustomDomainBindings(rt: CustomDomainRuntime, modelId?: number): boolean {
  let changed = false;
  if (modelId === undefined) {
    if (rt.bindings.size > 0) {
      rt.bindings.clear();
      changed = true;
    }
  } else {
    for (const [k, rule] of rt.bindings.entries()) {
      if (rule.target.modelId === modelId) {
        rt.bindings.delete(k);
        changed = true;
      }
    }
  }
  return changed;
}

export async function syncCustomDomain(rt: CustomDomainRuntime): Promise<void> {
  if (rt.onSync === undefined) {
    return;
  }
  const state: MaterialPhysicsDomainSyncState = Object.freeze({
    domain: rt.domain,
    revision: rt.revision,
    materials: Object.freeze(Array.from(rt.materials.values())),
    bindings: Object.freeze(Array.from(rt.bindings.values())),
  });
  await rt.onSync(state);
}
