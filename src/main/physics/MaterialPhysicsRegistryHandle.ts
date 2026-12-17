import type { SceneWorkerClient } from '../bridge/SceneWorkerClient.js';
import {
  DestructionMaterialStore,
  RIGID_BODY_PHYSICS_DOMAIN,
  readDestructionMaterialBindingTarget,
  type BuiltinDestructionMaterialId,
  type DestructionMaterialBindingRule,
  type DestructionMaterialBindingTarget,
  type DestructionMaterialChangeEvent,
  type DestructionMaterialDefinition,
  type DestructionMaterialId,
  type DestructionMaterialOverrides,
  type DestructionMaterialPatch,
  type DestructionMaterialProfileJson,
  type DestructionMaterialProperties,
} from '../../shared/destruction/DestructionMaterialProtocol.js';
import {
  isValidMaterialPhysicsDomain,
  readMaterialPhysicsRef,
  readModelFeatureMaterialPhysicsEntries,
  readModelMaterialPhysicsAssignment,
  type MaterialPhysicsDefinition,
  type MaterialPhysicsDomain,
  type MaterialPhysicsDomainHandle,
  type MaterialPhysicsDomainInfo,
  type MaterialPhysicsDomainRegistration,
  type MaterialPhysicsListFilter,
  type MaterialPhysicsPatch,
  type MaterialPhysicsRef,
  type MaterialPhysicsSnapshot,
  type ModelFeatureMaterialPhysicsEntry,
  type ModelMaterialPhysicsAssignment,
  type ModelMaterialPhysicsSnapshot,
  type NormalizedMaterialPhysicsRef,
} from '../../shared/physics/MaterialPhysicsProtocol.js';
import {
  bindingKey,
  clearCustomDomainBindings,
  createCustomDomainRuntime,
  makeClassInlineId,
  makeModelInlineId,
  registerInCustomDomain,
  removeInCustomDomain,
  resetCustomDomain,
  syncCustomDomain,
  updateInCustomDomain,
  validateDomainRegistrationInput,
  type CustomDomainRuntime,
} from './CustomMaterialDomainRuntime.js';

export type MaterialPhysicsChangeListener = (event: DestructionMaterialChangeEvent) => void;

/**
 * Global pluggable multi-domain physical material manager (`viewer.scene.materialPhysics`).
 *
 * - Built-in domain `'rigidBody'` ships with 22 architectural/BIM presets and synchronizes to Scene Worker + GPU MaterialTable.
 * - External modules (e.g. `'fluid'`, `'cloth'`, `'granular'`) call `registerDomain(...)` to plug in their own
 *   property validator, built-in presets, and `onSync` sink, receiving a domain-scoped handle (`domain(name)`).
 * - Core performs no implicit material inheritance (`extends`); external modules compose parameter objects directly.
 * - Strict opt-in: models/features without assigned physical material do not participate in physical interaction.
 */
export class MaterialPhysicsRegistryHandle {
  private readonly _rigidStore = new DestructionMaterialStore();
  private readonly _customDomains = new Map<string, CustomDomainRuntime>();
  private readonly _idToDomain = new Map<string, MaterialPhysicsDomain>();
  private readonly _listeners = new Set<MaterialPhysicsChangeListener>();
  private readonly _inlineIds = new Map<string, MaterialPhysicsDomain>();
  private readonly _inlineIdsByModel = new Map<number, Set<string>>();
  private _syncQueue: Promise<void> = Promise.resolve();
  private _onRigidSyncHook: ((event: DestructionMaterialChangeEvent) => Promise<void> | void) | undefined;
  private _globalRevision = 1;

  constructor(private readonly _bridge: SceneWorkerClient) {
    for (const snap of this._rigidStore.list()) {
      this._idToDomain.set(snap.id, RIGID_BODY_PHYSICS_DOMAIN);
    }
  }

  /** @internal Subscribe DestructionWorldHandle so active GPU mass-destruction sessions hot-update on rigidBody material changes. */
  setSyncHook(hook: ((event: DestructionMaterialChangeEvent) => Promise<void> | void) | undefined): void {
    this._onRigidSyncHook = hook;
  }

  // --- Pluggable Domain Registration ---

  /**
   * Register an external physical simulation domain (e.g. `'fluid'`, `'cloth'`, `'granular'`).
   * Returns a domain-scoped handle recommended for registering and managing materials in that domain.
   */
  async registerDomain<
    TProps extends Record<string, unknown> = Record<string, unknown>,
    TOverrides extends Record<string, unknown> = Record<string, unknown>,
  >(
    registration: MaterialPhysicsDomainRegistration<TProps, TOverrides>
  ): Promise<MaterialPhysicsDomainHandle<TProps, TOverrides>> {
    this._bridge.requireLive();
    const { domain, label } = validateDomainRegistrationInput(registration, this._customDomains);

    await this._enqueueTask(async () => {
      if (domain === RIGID_BODY_PHYSICS_DOMAIN || this._customDomains.has(domain)) {
        throw new Error(`Physical material domain '${domain}' is already registered.`);
      }
      const { runtime, stagedIds } = createCustomDomainRuntime(
        registration,
        domain,
        label,
        this._idToDomain
      );
      try {
        this._customDomains.set(domain, runtime);
        for (const id of stagedIds) {
          this._idToDomain.set(id, domain);
        }
        const rev = ++this._globalRevision;
        await syncCustomDomain(runtime);
        this._emitChange({ kind: 'domainRegistered', domain, revision: rev });
      } catch (error) {
        this._customDomains.delete(domain);
        for (const id of stagedIds) {
          if (this._idToDomain.get(id) === domain) {
            this._idToDomain.delete(id);
          }
        }
        throw error;
      }
    });

    return this.domain<TProps, TOverrides>(domain);
  }

  /** Unregister a previously registered external physical domain (built-in `'rigidBody'` cannot be unregistered). */
  async unregisterDomain(domain: MaterialPhysicsDomain): Promise<boolean> {
    this._bridge.requireLive();
    if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
      throw new Error(`Built-in domain '${RIGID_BODY_PHYSICS_DOMAIN}' cannot be unregistered.`);
    }
    return await this._enqueueTask(async () => {
      const runtime = this._customDomains.get(domain);
      if (runtime === undefined) {
        return false;
      }
      for (const id of runtime.materials.keys()) {
        if (this._idToDomain.get(id) === domain) {
          this._idToDomain.delete(id);
        }
        if (this._inlineIds.get(id) === domain) {
          this._inlineIds.delete(id);
        }
      }
      for (const [modelId, set] of this._inlineIdsByModel.entries()) {
        for (const id of Array.from(set)) {
          if (runtime.materials.has(id)) {
            set.delete(id);
          }
        }
        if (set.size === 0) {
          this._inlineIdsByModel.delete(modelId);
        }
      }
      runtime.materials.clear();
      runtime.bindings.clear();
      runtime.revision++;
      this._customDomains.delete(domain);
      const rev = ++this._globalRevision;
      await syncCustomDomain(runtime);
      this._emitChange({ kind: 'domainUnregistered', domain, revision: rev });
      return true;
    });
  }

  /** Synchronously check whether a physical domain is currently registered. */
  hasDomain(domain: MaterialPhysicsDomain): boolean {
    return domain === RIGID_BODY_PHYSICS_DOMAIN || this._customDomains.has(domain);
  }

  /** Synchronously list metadata for all registered physical domains. */
  listDomains(): readonly MaterialPhysicsDomainInfo[] {
    const out: MaterialPhysicsDomainInfo[] = [
      Object.freeze({
        domain: RIGID_BODY_PHYSICS_DOMAIN,
        label: 'Rigid Body & Destruction',
        builtin: true,
        materialCount: this.list({ domain: RIGID_BODY_PHYSICS_DOMAIN }).length,
      }),
    ];
    for (const rt of this._customDomains.values()) {
      out.push(
        Object.freeze({
          domain: rt.domain,
          label: rt.label,
          builtin: false,
          materialCount: this.list({ domain: rt.domain }).length,
        })
      );
    }
    return Object.freeze(out);
  }

  /** Synchronously list all currently registered physical simulation domain IDs. */
  getSupportedDomains(): readonly MaterialPhysicsDomain[] {
    return Object.freeze([RIGID_BODY_PHYSICS_DOMAIN, ...this._customDomains.keys()]);
  }

  /**
   * Obtain a domain-scoped handle (recommended entry for registering & managing materials inside a specific domain,
   * e.g. `viewer.scene.materialPhysics.domain('rigidBody')` or `viewer.scene.materialPhysics.domain('fluid')`).
   */
  domain<
    TProps extends Record<string, unknown> = Record<string, unknown>,
    TOverrides extends Record<string, unknown> = Record<string, unknown>,
  >(domainName: MaterialPhysicsDomain): MaterialPhysicsDomainHandle<TProps, TOverrides> {
    if (!this.hasDomain(domainName)) {
      throw new RangeError(
        `Physical domain '${String(domainName)}' is not registered. Call viewer.scene.materialPhysics.registerDomain() first.`
      );
    }
    return {
      domain: domainName,
      list: () => this.list({ domain: domainName }) as readonly MaterialPhysicsSnapshot<TProps, TOverrides>[],
      get: (id) => {
        const snap = this.get(id);
        return snap !== undefined && snap.domain === domainName
          ? (snap as MaterialPhysicsSnapshot<TProps, TOverrides>)
          : undefined;
      },
      has: (id) => {
        const snap = this.get(id);
        return snap !== undefined && snap.domain === domainName;
      },
      register: (def, options) =>
        this.register(
          { ...def, domain: domainName } as MaterialPhysicsDefinition<TProps, TOverrides>,
          options
        ),
      update: (id, patch) => {
        const owner = this._idToDomain.get(id);
        if (owner !== undefined && owner !== domainName) {
          throw new RangeError(`Material '${id}' belongs to domain '${owner}', not '${domainName}'.`);
        }
        return this.update(id, patch as MaterialPhysicsPatch) as Promise<
          MaterialPhysicsSnapshot<TProps, TOverrides>
        >;
      },
      remove: (id) => {
        const owner = this._idToDomain.get(id);
        if (owner !== undefined && owner !== domainName) {
          throw new RangeError(`Material '${id}' belongs to domain '${owner}', not '${domainName}'.`);
        }
        return this.remove(id);
      },
      reset: (id) => this._resetDomain(domainName, id),
      setClassDefault: (materialClass, material) =>
        this.setClassDefault(materialClass, material, domainName),
      getClassDefault: (materialClass) => this.getClassDefault(materialClass, domainName),
    };
  }

  // --- Shared Material Catalog Operations ---

  /**
   * Synchronously return shared registered physical material snapshots (excluding private model-inline materials).
   * Pass `{ domain: 'rigidBody' }` or `{ domain: 'fluid' }` to filter to one domain.
   */
  list(filter?: MaterialPhysicsListFilter): readonly MaterialPhysicsSnapshot[] {
    if (filter?.domain !== undefined) {
      if (!isValidMaterialPhysicsDomain(filter.domain)) {
        throw new TypeError(`Invalid material physics domain filter: ${String(filter.domain)}.`);
      }
      if (filter.domain === RIGID_BODY_PHYSICS_DOMAIN) {
        return Object.freeze(
          this._rigidStore.list().filter((m) => !this._inlineIds.has(m.id)) as unknown as MaterialPhysicsSnapshot[]
        );
      }
      const rt = this._customDomains.get(filter.domain);
      if (rt === undefined) {
        return Object.freeze([]);
      }
      return Object.freeze(Array.from(rt.materials.values()).filter((m) => !this._inlineIds.has(m.id)));
    }
    const combined: MaterialPhysicsSnapshot[] = [];
    for (const m of this._rigidStore.list()) {
      if (!this._inlineIds.has(m.id)) {
        combined.push(m as unknown as MaterialPhysicsSnapshot);
      }
    }
    for (const rt of this._customDomains.values()) {
      for (const m of rt.materials.values()) {
        if (!this._inlineIds.has(m.id)) {
          combined.push(m);
        }
      }
    }
    return Object.freeze(combined);
  }

  /** Synchronously read one registered physical material snapshot by ID across any registered domain. */
  get(id: DestructionMaterialId): MaterialPhysicsSnapshot | undefined {
    const domain = this._idToDomain.get(id);
    if (domain === undefined) {
      return undefined;
    }
    if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
      return this._rigidStore.get(id) as unknown as MaterialPhysicsSnapshot | undefined;
    }
    return this._customDomains.get(domain)?.materials.get(id);
  }

  /** Synchronously test whether a physical material ID is currently registered in any domain. */
  has(id: DestructionMaterialId): boolean {
    return this._idToDomain.has(id);
  }

  /**
   * Register a new shared physical material under an explicit `domain` (recommended: pass `domain` explicitly
   * or use `viewer.scene.materialPhysics.domain('rigidBody').register(...)`). No core inheritance (`extends`).
   */
  async register<
    TProps extends Record<string, unknown> = Record<string, unknown>,
    TOverrides extends Record<string, unknown> = Record<string, unknown>,
  >(
    definition: MaterialPhysicsDefinition<TProps, TOverrides>,
    options?: { readonly overwrite?: boolean | undefined }
  ): Promise<MaterialPhysicsSnapshot<TProps, TOverrides>> {
    this._bridge.requireLive();
    if (typeof definition !== 'object' || definition === null || Array.isArray(definition)) {
      throw new TypeError('Physical material definition must be an object.');
    }
    if ('extends' in definition && (definition as Record<string, unknown>).extends !== undefined) {
      throw new TypeError(
        'MaterialPhysics core does not support extends inheritance; compose complete properties in your external module.'
      );
    }
    const domain = definition.domain;
    if (!isValidMaterialPhysicsDomain(domain)) {
      throw new TypeError(
        "materialPhysics.register() requires an explicit 'domain' (e.g. 'rigidBody') or use materialPhysics.domain(name).register(...)."
      );
    }
    if (!this.hasDomain(domain)) {
      throw new RangeError(
        `Physical domain '${domain}' is not registered. Call viewer.scene.materialPhysics.registerDomain() first.`
      );
    }

    if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
      return (await this._enqueueTask(async () => {
        const existingDomain = this._idToDomain.get(definition.id);
        if (existingDomain !== undefined && existingDomain !== RIGID_BODY_PHYSICS_DOMAIN) {
          throw new Error(
            `Material id '${definition.id}' is already registered under domain '${existingDomain}'.`
          );
        }
        const snap = this._rigidStore.register(
          definition as unknown as DestructionMaterialDefinition,
          options
        );
        this._idToDomain.set(snap.id, RIGID_BODY_PHYSICS_DOMAIN);
        const rev = ++this._globalRevision;
        await this._syncRigidBody({ kind: 'registered', domain, materialId: snap.id, revision: rev });
        return snap as unknown as MaterialPhysicsSnapshot<TProps, TOverrides>;
      })) as MaterialPhysicsSnapshot<TProps, TOverrides>;
    }

    return await this._enqueueTask(async () => {
      const rt = this._customDomains.get(domain);
      if (rt === undefined) {
        throw new RangeError(`Physical domain '${domain}' is not registered.`);
      }
      const snap = registerInCustomDomain(rt, definition, this._idToDomain, options);
      const rev = ++this._globalRevision;
      await syncCustomDomain(rt);
      this._emitChange({ kind: 'registered', domain, materialId: snap.id, revision: rev });
      return snap as MaterialPhysicsSnapshot<TProps, TOverrides>;
    });
  }

  /** Partially update any registered physical material (built-in or custom, in any domain). */
  async update(
    id: DestructionMaterialId,
    patch: MaterialPhysicsPatch | DestructionMaterialPatch
  ): Promise<MaterialPhysicsSnapshot> {
    this._bridge.requireLive();
    return await this._enqueueTask(async () => {
      const domain = this._idToDomain.get(id);
      if (domain === undefined) {
        throw new RangeError(`Physical material '${id}' is not registered.`);
      }
      if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
        const snap = this._rigidStore.update(id, patch as DestructionMaterialPatch);
        const rev = ++this._globalRevision;
        await this._syncRigidBody({ kind: 'updated', domain, materialId: snap.id, revision: rev });
        return snap as unknown as MaterialPhysicsSnapshot;
      }
      const rt = this._customDomains.get(domain);
      if (rt === undefined) {
        throw new RangeError(`Physical domain '${domain}' is not registered.`);
      }
      const snap = updateInCustomDomain(rt, id, patch);
      const rev = ++this._globalRevision;
      await syncCustomDomain(rt);
      this._emitChange({ kind: 'updated', domain, materialId: snap.id, revision: rev });
      return snap;
    });
  }

  /** Remove a custom shared material from its domain (built-in presets cannot be removed; use `reset`). */
  async remove(id: DestructionMaterialId): Promise<boolean> {
    this._bridge.requireLive();
    return await this._enqueueTask(async () => {
      const domain = this._idToDomain.get(id);
      if (domain === undefined) {
        return false;
      }
      if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
        const removed = this._rigidStore.remove(id, true);
        if (removed) {
          this._idToDomain.delete(id);
          this._inlineIds.delete(id);
          const rev = ++this._globalRevision;
          await this._syncRigidBody({ kind: 'removed', domain, materialId: id, revision: rev });
        }
        return removed;
      }
      const rt = this._customDomains.get(domain);
      if (rt === undefined) {
        return false;
      }
      const removed = removeInCustomDomain(rt, id, this._idToDomain, this._inlineIds);
      if (!removed) {
        return false;
      }
      const rev = ++this._globalRevision;
      await syncCustomDomain(rt);
      this._emitChange({ kind: 'removed', domain, materialId: id, revision: rev });
      return true;
    });
  }

  /** Restore one built-in material by ID, or restore all domains & bindings back to factory defaults when omitted. */
  async reset(id?: DestructionMaterialId): Promise<void> {
    this._bridge.requireLive();
    if (id !== undefined) {
      const domain = this._idToDomain.get(id) ?? RIGID_BODY_PHYSICS_DOMAIN;
      await this._resetDomain(domain, id);
      return;
    }
    await this._enqueueTask(async () => {
      this._inlineIds.clear();
      this._inlineIdsByModel.clear();
      this._rigidStore.reset();
      this._idToDomain.clear();
      for (const m of this._rigidStore.list()) {
        this._idToDomain.set(m.id, RIGID_BODY_PHYSICS_DOMAIN);
      }
      for (const rt of this._customDomains.values()) {
        resetCustomDomain(rt, this._idToDomain);
      }
      const rev = ++this._globalRevision;
      await this._syncRigidBody({ kind: 'reset', domain: RIGID_BODY_PHYSICS_DOMAIN, revision: rev });
      for (const rt of this._customDomains.values()) {
        await syncCustomDomain(rt);
        this._emitChange({ kind: 'reset', domain: rt.domain, revision: rev });
      }
    });
  }

  /** Synchronously read the scene-wide default material ID for `'translucent'` or `'opaque'` in a domain (`undefined` = opt-out). */
  getClassDefault(
    materialClass: 'translucent' | 'opaque',
    domain: MaterialPhysicsDomain = RIGID_BODY_PHYSICS_DOMAIN
  ): DestructionMaterialId | undefined {
    if (materialClass !== 'translucent' && materialClass !== 'opaque') {
      throw new TypeError(`materialClass must be 'translucent' or 'opaque'.`);
    }
    if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
      const rule = this._rigidStore
        .listBindings()
        .find(
          (b) =>
            b.target.kind === 'materialClass' &&
            b.target.materialClass === materialClass &&
            b.target.modelId === undefined
        );
      return rule?.materialId;
    }
    return this._customDomains.get(domain)?.bindings.get(`class:*:${materialClass}`)?.materialId;
  }

  /** Set or clear (`null`) the scene-wide default physical material for `'translucent'` or `'opaque'` in a domain. */
  async setClassDefault(
    materialClass: 'translucent' | 'opaque',
    material: MaterialPhysicsRef | null,
    domainHint?: MaterialPhysicsDomain
  ): Promise<void> {
    this._bridge.requireLive();
    if (materialClass !== 'translucent' && materialClass !== 'opaque') {
      throw new TypeError(`materialClass must be 'translucent' or 'opaque'.`);
    }
    const normalized = material === null ? null : readMaterialPhysicsRef(material, 'material');
    const target: DestructionMaterialBindingTarget = { kind: 'materialClass', materialClass };
    await this._enqueueTask(async () => {
      if (normalized === null) {
        const targetDomain = domainHint ?? RIGID_BODY_PHYSICS_DOMAIN;
        const inlineId = makeClassInlineId(targetDomain, materialClass);
        if (targetDomain === RIGID_BODY_PHYSICS_DOMAIN) {
          const removedRule = this._rigidStore.removeBinding(target);
          const removedInline = this._retireInlineId(inlineId, undefined);
          if (removedRule || removedInline) {
            const rev = ++this._globalRevision;
            await this._syncRigidBody({ kind: 'bindingChanged', domain: targetDomain, revision: rev });
          }
          return;
        }
        const rt = this._customDomains.get(targetDomain);
        if (rt === undefined) {
          return;
        }
        const removedRule = rt.bindings.delete(bindingKey(target));
        const removedInline = this._retireInlineId(inlineId, undefined);
        if (removedRule || removedInline) {
          rt.revision++;
          const rev = ++this._globalRevision;
          await syncCustomDomain(rt);
          this._emitChange({ kind: 'bindingChanged', domain: targetDomain, revision: rev });
        }
        return;
      }

      const resolvedDomain = this._resolveRefDomain(normalized, domainHint);
      const inlineId = makeClassInlineId(resolvedDomain, materialClass);
      const matId = this._upsertRefInDomain(normalized, resolvedDomain, inlineId, undefined);
      const rev = ++this._globalRevision;
      if (resolvedDomain === RIGID_BODY_PHYSICS_DOMAIN) {
        this._rigidStore.bind([{ target, materialId: matId }]);
        await this._syncRigidBody({ kind: 'bindingChanged', domain: resolvedDomain, revision: rev });
      } else {
        const rt = this._customDomains.get(resolvedDomain)!;
        rt.bindings.set(bindingKey(target), Object.freeze({ target, materialId: matId }));
        rt.revision++;
        await syncCustomDomain(rt);
        this._emitChange({ kind: 'bindingChanged', domain: resolvedDomain, revision: rev });
      }
    });
  }

  /** Synchronously return all active low-level material binding rules (defaults to `'rigidBody'`). */
  listBindings(domain: MaterialPhysicsDomain = RIGID_BODY_PHYSICS_DOMAIN): readonly DestructionMaterialBindingRule[] {
    if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
      return this._rigidStore.listBindings();
    }
    const rt = this._customDomains.get(domain);
    return rt !== undefined ? Object.freeze(Array.from(rt.bindings.values())) : Object.freeze([]);
  }

  /** Low-level batch bind (prefer `model.setMaterialPhysics` / `model.setFeatureMaterialPhysics`). */
  async bind(rules: readonly DestructionMaterialBindingRule[]): Promise<void> {
    this._bridge.requireLive();
    await this._enqueueTask(async () => {
      const rigidRules: DestructionMaterialBindingRule[] = [];
      const customByDomain = new Map<string, DestructionMaterialBindingRule[]>();
      for (const r of rules) {
        const domain = this._idToDomain.get(r.materialId);
        if (domain === undefined) {
          throw new RangeError(`Cannot bind unknown physical material '${r.materialId}'.`);
        }
        if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
          rigidRules.push(r);
        } else {
          const list = customByDomain.get(domain) ?? [];
          list.push(r);
          customByDomain.set(domain, list);
        }
      }
      const rev = ++this._globalRevision;
      if (rigidRules.length > 0) {
        this._rigidStore.bind(rigidRules);
        await this._syncRigidBody({ kind: 'bindingChanged', domain: RIGID_BODY_PHYSICS_DOMAIN, revision: rev });
      }
      for (const [domain, list] of customByDomain.entries()) {
        const rt = this._customDomains.get(domain)!;
        for (const rule of list) {
          const target = readDestructionMaterialBindingTarget(rule.target);
          rt.bindings.set(bindingKey(target), Object.freeze({ target, materialId: rule.materialId }));
        }
        rt.revision++;
        await syncCustomDomain(rt);
        this._emitChange({ kind: 'bindingChanged', domain, revision: rev });
      }
    });
  }

  /** Clear material bindings for one model or all bindings (optionally scoped to one `domain`). */
  async clearBindings(modelId?: number, domainFilter?: MaterialPhysicsDomain): Promise<void> {
    this._bridge.requireLive();
    if (modelId !== undefined && (!Number.isSafeInteger(modelId) || modelId < 1)) {
      throw new RangeError('modelId must be a positive safe integer.');
    }
    await this._enqueueTask(async () => {
      const rev = ++this._globalRevision;
      if (domainFilter === undefined || domainFilter === RIGID_BODY_PHYSICS_DOMAIN) {
        const before = this._rigidStore.revision;
        this._rigidStore.clearBindings(modelId);
        const retired = this._retireInlineIdsForScope(modelId, RIGID_BODY_PHYSICS_DOMAIN);
        if (this._rigidStore.revision !== before || retired) {
          await this._syncRigidBody({ kind: 'bindingChanged', domain: RIGID_BODY_PHYSICS_DOMAIN, revision: rev });
        }
      }
      for (const rt of this._customDomains.values()) {
        if (domainFilter !== undefined && domainFilter !== rt.domain) {
          continue;
        }
        let changed = clearCustomDomainBindings(rt, modelId);
        if (this._retireInlineIdsForScope(modelId, rt.domain)) {
          changed = true;
        }
        if (changed) {
          rt.revision++;
          await syncCustomDomain(rt);
          this._emitChange({ kind: 'bindingChanged', domain: rt.domain, revision: rev });
        }
      }
    });
  }

  /** Export rigid-body custom / modified built-in materials and binding rules as versioned JSON (64-bit safe). */
  exportProfile(): DestructionMaterialProfileJson {
    return this._rigidStore.exportProfile();
  }

  /** Atomically validate, import, and synchronize a versioned rigid-body material profile JSON. */
  async importProfile(profile: DestructionMaterialProfileJson): Promise<void> {
    this._bridge.requireLive();
    await this._enqueueTask(async () => {
      this._retireInlineIdsForScope(undefined, RIGID_BODY_PHYSICS_DOMAIN);
      this._rigidStore.importProfile(profile);
      for (const [id, dom] of Array.from(this._idToDomain.entries())) {
        if (dom === RIGID_BODY_PHYSICS_DOMAIN && !this._rigidStore.has(id)) {
          this._idToDomain.delete(id);
        }
      }
      for (const m of this._rigidStore.list()) {
        this._idToDomain.set(m.id, RIGID_BODY_PHYSICS_DOMAIN);
      }
      const rev = ++this._globalRevision;
      await this._syncRigidBody({ kind: 'imported', domain: RIGID_BODY_PHYSICS_DOMAIN, revision: rev });
    });
  }

  /** Subscribe to confirmed physical material & domain mutations; returns an unsubscribe callback. */
  onChange(listener: MaterialPhysicsChangeListener): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  // --- Model-Owned Scheme-B Integration (Multi-Domain Isolated) ---

  /** @internal Validate an assignment synchronously before remote model creation so bad IDs/domains fail atomically. */
  assertModelAssignmentValid(assignment: ModelMaterialPhysicsAssignment): void {
    const normalized = readModelMaterialPhysicsAssignment(assignment, 'materialPhysics');
    if (normalized.defaultRef !== undefined) {
      this._assertRefValid(normalized.defaultRef);
    }
    if (normalized.translucentRef !== undefined) {
      this._assertRefValid(normalized.translucentRef);
    }
    if (normalized.opaqueRef !== undefined) {
      this._assertRefValid(normalized.opaqueRef);
    }
  }

  /** @internal Apply model-level physical material assignment (isolated per physical domain). */
  async setModelMaterialPhysics(
    modelId: number,
    assignment: ModelMaterialPhysicsAssignment | null
  ): Promise<void> {
    this._bridge.requireLive();
    if (assignment === null) {
      await this.clearModelMaterialPhysics(modelId);
      return;
    }
    const normalized = readModelMaterialPhysicsAssignment(assignment, 'materialPhysics');
    await this._enqueueTask(async () => {
      const byDomain = new Map<
        MaterialPhysicsDomain,
        {
          defaultRef?: NormalizedMaterialPhysicsRef;
          translucentRef?: NormalizedMaterialPhysicsRef;
          opaqueRef?: NormalizedMaterialPhysicsRef;
        }
      >();
      const addSlot = (
        slot: 'defaultRef' | 'translucentRef' | 'opaqueRef',
        ref: NormalizedMaterialPhysicsRef | undefined
      ): void => {
        if (ref === undefined) {
          return;
        }
        const dom = this._resolveRefDomain(ref);
        const bucket = byDomain.get(dom) ?? {};
        bucket[slot] = ref;
        byDomain.set(dom, bucket);
      };
      addSlot('defaultRef', normalized.defaultRef);
      addSlot('translucentRef', normalized.translucentRef);
      addSlot('opaqueRef', normalized.opaqueRef);

      const rev = ++this._globalRevision;
      for (const [domain, bucket] of byDomain.entries()) {
        const modelTarget: DestructionMaterialBindingTarget = { kind: 'model', modelId };
        const transTarget: DestructionMaterialBindingTarget = {
          kind: 'materialClass',
          materialClass: 'translucent',
          modelId,
        };
        const opaqueTarget: DestructionMaterialBindingTarget = {
          kind: 'materialClass',
          materialClass: 'opaque',
          modelId,
        };
        const defInline = makeModelInlineId(domain, modelId, 'default');
        const transInline = makeModelInlineId(domain, modelId, 'translucent');
        const opaqueInline = makeModelInlineId(domain, modelId, 'opaque');

        const rulesToBind: DestructionMaterialBindingRule[] = [];
        const targetsToRemove: DestructionMaterialBindingTarget[] = [];
        const hasClassSplit = bucket.translucentRef !== undefined || bucket.opaqueRef !== undefined;

        if (hasClassSplit) {
          targetsToRemove.push(modelTarget);
          this._retireInlineId(defInline, modelId);

          const effTrans = bucket.translucentRef ?? bucket.defaultRef;
          if (effTrans !== undefined) {
            const id = this._upsertRefInDomain(effTrans, domain, transInline, modelId);
            rulesToBind.push({ target: transTarget, materialId: id });
          } else {
            targetsToRemove.push(transTarget);
            this._retireInlineId(transInline, modelId);
          }

          const effOpaque = bucket.opaqueRef ?? bucket.defaultRef;
          if (effOpaque !== undefined) {
            const id = this._upsertRefInDomain(effOpaque, domain, opaqueInline, modelId);
            rulesToBind.push({ target: opaqueTarget, materialId: id });
          } else {
            targetsToRemove.push(opaqueTarget);
            this._retireInlineId(opaqueInline, modelId);
          }
        } else {
          targetsToRemove.push(transTarget, opaqueTarget);
          this._retireInlineId(transInline, modelId);
          this._retireInlineId(opaqueInline, modelId);
          if (bucket.defaultRef !== undefined) {
            const id = this._upsertRefInDomain(bucket.defaultRef, domain, defInline, modelId);
            rulesToBind.push({ target: modelTarget, materialId: id });
          }
        }

        if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
          for (const t of targetsToRemove) {
            this._rigidStore.removeBinding(t);
          }
          if (rulesToBind.length > 0) {
            this._rigidStore.bind(rulesToBind);
          }
          await this._syncRigidBody({ kind: 'bindingChanged', domain, revision: rev });
        } else {
          const rt = this._customDomains.get(domain)!;
          for (const t of targetsToRemove) {
            rt.bindings.delete(bindingKey(t));
          }
          for (const r of rulesToBind) {
            rt.bindings.set(bindingKey(r.target), Object.freeze(r));
          }
          rt.revision++;
          await syncCustomDomain(rt);
          this._emitChange({ kind: 'bindingChanged', domain, revision: rev });
        }
      }
    });
  }

  /** @internal Apply batch component/feature physical material overrides scoped to one `ModelHandle`. */
  async setModelFeatureMaterialPhysics(
    modelId: number,
    entries: readonly ModelFeatureMaterialPhysicsEntry[]
  ): Promise<void> {
    this._bridge.requireLive();
    const normalized = readModelFeatureMaterialPhysicsEntries(entries);
    await this._enqueueTask(async () => {
      for (const entry of normalized) {
        if (entry.ref !== null) {
          this._assertRefValid(entry.ref);
        }
      }

      const dirtyDomains = new Set<MaterialPhysicsDomain>();
      const rigidBind: DestructionMaterialBindingRule[] = [];

      for (const entry of normalized) {
        const target: DestructionMaterialBindingTarget =
          entry.kind === 'component'
            ? { kind: 'component', modelId, component: entry.component }
            : { kind: 'feature', modelId, featureId: entry.featureId };
        const suffix = entry.kind === 'component' ? `c${entry.component}` : `f${String(entry.featureId)}`;

        if (entry.ref === null) {
          const rbInline = makeModelInlineId(RIGID_BODY_PHYSICS_DOMAIN, modelId, suffix);
          if (this._rigidStore.removeBinding(target) || this._retireInlineId(rbInline, modelId)) {
            dirtyDomains.add(RIGID_BODY_PHYSICS_DOMAIN);
          }
          for (const rt of this._customDomains.values()) {
            const cInline = makeModelInlineId(rt.domain, modelId, suffix);
            if (rt.bindings.delete(bindingKey(target)) || this._retireInlineId(cInline, modelId)) {
              dirtyDomains.add(rt.domain);
            }
          }
        } else {
          const domain = this._resolveRefDomain(entry.ref);
          const inlineId = makeModelInlineId(domain, modelId, suffix);
          const matId = this._upsertRefInDomain(entry.ref, domain, inlineId, modelId);
          dirtyDomains.add(domain);
          if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
            rigidBind.push({ target, materialId: matId });
          } else {
            const rt = this._customDomains.get(domain)!;
            rt.bindings.set(bindingKey(target), Object.freeze({ target, materialId: matId }));
          }
        }
      }

      if (dirtyDomains.size === 0) {
        return;
      }
      const rev = ++this._globalRevision;
      if (dirtyDomains.has(RIGID_BODY_PHYSICS_DOMAIN)) {
        if (rigidBind.length > 0) {
          this._rigidStore.bind(rigidBind);
        }
        await this._syncRigidBody({
          kind: 'bindingChanged',
          domain: RIGID_BODY_PHYSICS_DOMAIN,
          revision: rev,
        });
      }
      for (const dom of dirtyDomains) {
        if (dom === RIGID_BODY_PHYSICS_DOMAIN) {
          continue;
        }
        const rt = this._customDomains.get(dom);
        if (rt !== undefined) {
          rt.revision++;
          await syncCustomDomain(rt);
          this._emitChange({ kind: 'bindingChanged', domain: dom, revision: rev });
        }
      }
    });
  }

  /** @internal Synchronously inspect physical materials currently assigned to one model (defaulting to `'rigidBody'`). */
  getModelMaterialPhysics(
    modelId: number,
    domain: MaterialPhysicsDomain = RIGID_BODY_PHYSICS_DOMAIN
  ): ModelMaterialPhysicsSnapshot {
    const activeDomains: MaterialPhysicsDomain[] = [];
    if (this._rigidStore.listBindings().some((r) => r.target.modelId === modelId)) {
      activeDomains.push(RIGID_BODY_PHYSICS_DOMAIN);
    }
    for (const rt of this._customDomains.values()) {
      for (const r of rt.bindings.values()) {
        if (r.target.modelId === modelId) {
          activeDomains.push(rt.domain);
          break;
        }
      }
    }

    let defaultMaterial: MaterialPhysicsSnapshot | undefined;
    let translucentMaterial: MaterialPhysicsSnapshot | undefined;
    let opaqueMaterial: MaterialPhysicsSnapshot | undefined;
    let featureRuleCount = 0;

    const rules = this.listBindings(domain);
    for (const rule of rules) {
      const t = rule.target;
      if (t.modelId !== modelId) {
        continue;
      }
      if (t.kind === 'model') {
        defaultMaterial = this.get(rule.materialId);
      } else if (t.kind === 'materialClass' && t.materialClass === 'translucent') {
        translucentMaterial = this.get(rule.materialId);
      } else if (t.kind === 'materialClass' && t.materialClass === 'opaque') {
        opaqueMaterial = this.get(rule.materialId);
      } else if (t.kind === 'component' || t.kind === 'feature') {
        featureRuleCount++;
      }
    }

    return Object.freeze({
      modelId,
      domain,
      domains: Object.freeze(activeDomains),
      defaultMaterial,
      translucentMaterial,
      opaqueMaterial,
      featureRuleCount,
    });
  }

  /** @internal Clear model-level & feature-level physical materials for one model (all domains or one specified domain). */
  async clearModelMaterialPhysics(modelId: number, domain?: MaterialPhysicsDomain): Promise<void> {
    await this.clearBindings(modelId, domain);
  }

  /** @internal Automatically clean bindings and inline private slots across all domains when a `ModelHandle` is destroyed. */
  onModelDestroyed(modelId: number): void {
    const hasInline = this._inlineIdsByModel.has(modelId);
    const hasRigid = this._rigidStore.listBindings().some((r) => r.target.modelId === modelId);
    let hasCustom = false;
    for (const rt of this._customDomains.values()) {
      for (const r of rt.bindings.values()) {
        if (r.target.modelId === modelId) {
          hasCustom = true;
          break;
        }
      }
      if (hasCustom) {
        break;
      }
    }
    if (!hasInline && !hasRigid && !hasCustom) {
      return;
    }
    void this.clearBindings(modelId).catch(() => undefined);
  }

  /** @internal Resolve effective `'rigidBody'` physical material using strict 6-level opt-in chain (`undefined` = no physics). */
  resolveLocal(
    ctx: Parameters<DestructionMaterialStore['resolve']>[0]
  ): ReturnType<DestructionMaterialStore['resolve']> {
    return this._rigidStore.resolve(ctx);
  }

  /** @internal Check whether a model participates in `'rigidBody'` physical interaction under `materialFilter`. */
  hasModelPhysics(modelId: number, materialFilter: 'glass' | 'opaque' | 'all' = 'all'): boolean {
    return this._rigidStore.hasModelPhysics(modelId, materialFilter);
  }

  /** @internal Resolve coarse `'rigidBody'` material driving full-building GPU mass destruction (`undefined` = opt-out). */
  resolveMassMaterial(
    modelId: number | undefined,
    materialFilter: 'glass' | 'opaque' | 'all',
    explicitMaterial?: DestructionMaterialId
  ): ReturnType<DestructionMaterialStore['resolveMassMaterial']> {
    return this._rigidStore.resolveMassMaterial(modelId, materialFilter, explicitMaterial);
  }

  /** @internal Reclaim retired GPU material slots once active fracture & shatter pools have been cleared. */
  reclaimRetiredSlots(): void {
    this._rigidStore.reclaimRetiredSlots();
  }

  /** @internal Clear listeners on Viewer teardown. */
  destroy(): void {
    this._listeners.clear();
    this._onRigidSyncHook = undefined;
  }

  // --- Internal Helpers ---

  private async _resetDomain(domain: MaterialPhysicsDomain, id?: DestructionMaterialId): Promise<void> {
    await this._enqueueTask(async () => {
      if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
        if (id === undefined) {
          this._retireInlineIdsForScope(undefined, RIGID_BODY_PHYSICS_DOMAIN);
          this._rigidStore.reset();
          for (const [matId, dom] of Array.from(this._idToDomain.entries())) {
            if (dom === RIGID_BODY_PHYSICS_DOMAIN) {
              this._idToDomain.delete(matId);
            }
          }
          for (const m of this._rigidStore.list()) {
            this._idToDomain.set(m.id, RIGID_BODY_PHYSICS_DOMAIN);
          }
        } else {
          this._rigidStore.reset(id as BuiltinDestructionMaterialId);
        }
        const rev = ++this._globalRevision;
        await this._syncRigidBody({
          kind: 'reset',
          domain,
          ...(id === undefined ? {} : { materialId: id }),
          revision: rev,
        });
        return;
      }

      const rt = this._customDomains.get(domain);
      if (rt === undefined) {
        throw new RangeError(`Physical domain '${domain}' is not registered.`);
      }
      if (id === undefined) {
        this._retireInlineIdsForScope(undefined, domain);
      }
      resetCustomDomain(rt, this._idToDomain, id);
      const rev = ++this._globalRevision;
      await syncCustomDomain(rt);
      this._emitChange({
        kind: 'reset',
        domain,
        ...(id === undefined ? {} : { materialId: id }),
        revision: rev,
      });
    });
  }

  private _assertRefValid(ref: NormalizedMaterialPhysicsRef): void {
    if (ref.kind === 'id') {
      if (!this._idToDomain.has(ref.id)) {
        throw new RangeError(
          `Unknown physical material '${ref.id}'. Register it via viewer.scene.materialPhysics.domain(...).register() first.`
        );
      }
      return;
    }
    if (!this.hasDomain(ref.domain)) {
      throw new RangeError(
        `Physical domain '${ref.domain}' is not registered. Call viewer.scene.materialPhysics.registerDomain() first.`
      );
    }
    if (ref.domain !== RIGID_BODY_PHYSICS_DOMAIN) {
      const rt = this._customDomains.get(ref.domain)!;
      rt.validateProperties(ref.rawProperties);
      if (ref.rawOverrides !== undefined && rt.validateOverrides !== undefined) {
        rt.validateOverrides(ref.rawOverrides);
      }
    }
  }

  private _resolveRefDomain(
    ref: NormalizedMaterialPhysicsRef,
    expectedDomain?: MaterialPhysicsDomain
  ): MaterialPhysicsDomain {
    this._assertRefValid(ref);
    const actualDomain = ref.kind === 'id' ? this._idToDomain.get(ref.id)! : ref.domain;
    if (expectedDomain !== undefined && actualDomain !== expectedDomain) {
      throw new RangeError(
        `Physical material belongs to domain '${actualDomain}', expected domain '${expectedDomain}'.`
      );
    }
    return actualDomain;
  }

  private _upsertRefInDomain(
    ref: NormalizedMaterialPhysicsRef,
    domain: MaterialPhysicsDomain,
    inlineId: DestructionMaterialId,
    modelId: number | undefined
  ): DestructionMaterialId {
    if (ref.kind === 'id') {
      this._retireInlineId(inlineId, modelId);
      return ref.id;
    }
    if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
      this._rigidStore.register(
        {
          id: inlineId,
          domain: RIGID_BODY_PHYSICS_DOMAIN,
          ...(ref.label === undefined ? {} : { label: ref.label }),
          properties: ref.rawProperties as DestructionMaterialProperties,
          ...(ref.rawOverrides === undefined
            ? {}
            : { overrides: ref.rawOverrides as DestructionMaterialOverrides }),
          ...(ref.fallbackInteriorRgba === undefined
            ? {}
            : { fallbackInteriorRgba: ref.fallbackInteriorRgba }),
        },
        { overwrite: true }
      );
      this._idToDomain.set(inlineId, RIGID_BODY_PHYSICS_DOMAIN);
    } else {
      const rt = this._customDomains.get(domain)!;
      registerInCustomDomain(
        rt,
        {
          id: inlineId,
          domain,
          ...(ref.label === undefined ? {} : { label: ref.label }),
          properties: ref.rawProperties as Record<string, unknown>,
          ...(ref.rawOverrides === undefined
            ? {}
            : { overrides: ref.rawOverrides as Record<string, unknown> }),
        },
        this._idToDomain,
        { overwrite: true }
      );
    }
    this._inlineIds.set(inlineId, domain);
    if (modelId !== undefined) {
      let set = this._inlineIdsByModel.get(modelId);
      if (set === undefined) {
        set = new Set();
        this._inlineIdsByModel.set(modelId, set);
      }
      set.add(inlineId);
    }
    return inlineId;
  }

  private _retireInlineId(inlineId: DestructionMaterialId, modelId: number | undefined): boolean {
    const domain = this._inlineIds.get(inlineId);
    if (domain === undefined) {
      return false;
    }
    this._inlineIds.delete(inlineId);
    this._idToDomain.delete(inlineId);
    if (modelId !== undefined) {
      const set = this._inlineIdsByModel.get(modelId);
      if (set !== undefined) {
        set.delete(inlineId);
        if (set.size === 0) {
          this._inlineIdsByModel.delete(modelId);
        }
      }
    }
    if (domain === RIGID_BODY_PHYSICS_DOMAIN) {
      return this._rigidStore.remove(inlineId, true);
    }
    const rt = this._customDomains.get(domain);
    return rt !== undefined ? rt.materials.delete(inlineId) : false;
  }

  private _retireInlineIdsForScope(
    modelId: number | undefined,
    domainFilter: MaterialPhysicsDomain
  ): boolean {
    let changed = false;
    if (modelId === undefined) {
      for (const [id, dom] of Array.from(this._inlineIds.entries())) {
        if (dom === domainFilter) {
          if (this._retireInlineId(id, undefined)) {
            changed = true;
          }
        }
      }
      for (const [mId, set] of Array.from(this._inlineIdsByModel.entries())) {
        for (const id of Array.from(set)) {
          if (!this._inlineIds.has(id)) {
            set.delete(id);
          }
        }
        if (set.size === 0) {
          this._inlineIdsByModel.delete(mId);
        }
      }
      return changed;
    }
    const set = this._inlineIdsByModel.get(modelId);
    if (set === undefined) {
      return false;
    }
    for (const id of Array.from(set)) {
      if (this._inlineIds.get(id) === domainFilter) {
        if (this._retireInlineId(id, modelId)) {
          changed = true;
        }
      }
    }
    return changed;
  }

  private async _syncRigidBody(event: DestructionMaterialChangeEvent): Promise<void> {
    const payload = this._rigidStore.toSyncPayload();
    await this._bridge.request({ type: 'syncDestructionMaterials', payload });
    if (this._onRigidSyncHook !== undefined) {
      await this._onRigidSyncHook(event);
    }
    this._emitChange(event);
  }

  private _emitChange(event: DestructionMaterialChangeEvent): void {
    for (const listener of Array.from(this._listeners)) {
      try {
        listener(event);
      } catch {
        // Isolate listener errors from SDK promises.
      }
    }
  }

  private _enqueueTask<T>(work: () => Promise<T>): Promise<T> {
    const task = this._syncQueue.then(async () => {
      this._bridge.requireLive();
      return await work();
    });
    this._syncQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }
}
