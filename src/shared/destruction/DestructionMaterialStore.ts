import {
  BUILTIN_DESTRUCTION_MATERIAL_IDS,
  BUILTIN_DESTRUCTION_MATERIALS,
  deriveDestructionPhysics,
  freezeDestructionMaterialSnapshot,
  GPU_DESTRUCTION_MATERIAL_FLOATS_PER_SLOT,
  GPU_DESTRUCTION_MATERIAL_MAX_SLOTS,
  isBuiltinDestructionMaterialId,
  isValidDestructionMaterialId,
  packGpuDestructionMaterialSlot,
  type BuiltinDestructionMaterialId,
  type DestructionMaterialBindingRule,
  type DestructionMaterialBindingTarget,
  type DestructionMaterialDefinition,
  type DestructionMaterialId,
  type DestructionMaterialOverrides,
  type DestructionMaterialPatch,
  type DestructionMaterialProfileJson,
  type DestructionMaterialProperties,
  type DestructionMaterialSelector,
  type DestructionMaterialSnapshot,
  type DestructionMaterialSyncPayload,
} from './DestructionMaterialCatalog.js';
import {
  readDestructionMaterialBindingRule,
  readDestructionMaterialBindingTarget,
  readDestructionMaterialDefinition,
  readDestructionMaterialPatch,
  readDestructionMaterialProfile,
  serializeDestructionMaterialBinding,
} from './DestructionMaterialValidators.js';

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
    const snap = freezeDestructionMaterialSnapshot(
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
    const snap = freezeDestructionMaterialSnapshot(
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
        freezeDestructionMaterialSnapshot(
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
        freezeDestructionMaterialSnapshot(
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
    if (
      checkTrans &&
      (this._bindings.has(`class:${modelId}:translucent`) || this._bindings.has('class:*:translucent'))
    ) {
      return true;
    }
    if (
      checkOpaque &&
      (this._bindings.has(`class:${modelId}:opaque`) || this._bindings.has('class:*:opaque'))
    ) {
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
        freezeDestructionMaterialSnapshot(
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
      const frozen = freezeDestructionMaterialSnapshot(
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
