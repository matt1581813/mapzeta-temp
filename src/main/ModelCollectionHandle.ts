import { defaultAssetLoaderGroup, type AssetLoaderGroup } from '../shared/assets/AssetLoaderOptions.js';
import { readModelOptions } from '../shared/protocol/ModelProtocol.js';
import type { ModelOptions, ModelSnapshot } from '../shared/protocol/ModelProtocol.js';
import {
  readFeatureTransformProgramOptions,
  type FeatureTransformProgramOptions,
} from '../shared/protocol/FeatureTransformProgramProtocol.js';
import {
  readFeatureFractureOptions,
  type FeatureFractureOptions,
  type FeatureFractureResult,
  type FeatureFractureRuntimeSnapshot,
  type FracturePhysicsBackendMode,
} from '../shared/protocol/FeatureFractureProtocol.js';
import {
  readImpactFractureConfig,
  readPhysicsFieldDesc,
  type ImpactFractureOptions,
  type PhysicsFieldOptions,
} from '../shared/fields/FieldTypes.js';
import {
  readModelExplodeOptions,
  readModelFeatureStyleEntries,
  readModelStyleTargets,
  type ModelExplodeOptions,
  type ModelFeatureStyleEntry,
  type ModelStyleTarget,
} from '../shared/protocol/ModelStyleProtocol.js';
import { FeatureTransformProgramHandle } from './FeatureTransformProgramHandle.js';
import { ModelHandle } from './ModelHandle.js';
import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';
import type { ResourceCacheHandle } from './ResourceCacheHandle.js';
import type { MaterialPhysicsRegistryHandle } from './physics/MaterialPhysicsRegistryHandle.js';

/** Main-side object identities and local loading signals; model bytes, preparation and GPU owners are remote. */
export class ModelCollectionHandle {
  private readonly _bridge: SceneWorkerClient;
  private readonly _models = new Map<number, ModelHandle>();
  private readonly _programs = new Map<number, FeatureTransformProgramHandle>();
  private _nextId = 1;
  private _nextProgramId = 1;
  /**
   * @internal
   * @param bridge The existing Viewer Scene channel, with terminal model events.
   * @param cache Same Viewer's policy owner, which converts cache handles to ids.
   */
  constructor(
    bridge: SceneWorkerClient,
    private readonly _cache: ResourceCacheHandle,
    private readonly _materialPhysics?: MaterialPhysicsRegistryHandle
  ) {
    this._bridge = bridge;
    if (_materialPhysics !== undefined) {
      this._knownDestructionMaterials = _materialPhysics;
    }
    bridge.addEventListener('modelState', this._onState);
    bridge.addEventListener('error', this._onError);
  }
  /** Synchronously return all currently registered `ModelHandle` instances in this scene. */
  list(): readonly ModelHandle[] {
    this._bridge.requireLive();
    return Object.freeze(Array.from(this._models.values()));
  }
  /**
   * @param options Cesium-shaped URL/affine matrix/scale/show and optional main-local signal.
   * @returns Loading handle after a short ACK; readyPromise reports actual CPU/GPU readiness.
   * @throws Invalid input, cancellation, capacity or actual creation failure.
   */
  async add(options: ModelOptions): Promise<ModelHandle> {
    return this.addToGroup(options, defaultAssetLoaderGroup);
  }

  /** @internal All asset groups use this collection for model identities and events. */
  async addToGroup(options: ModelOptions, group: AssetLoaderGroup): Promise<ModelHandle> {
    this._bridge.requireLive();
    const { configuration, signal, materialPhysics } = readModelOptions(
      options?.cache === undefined ? options : { ...options, cache: this._cache.policyId(options.cache) }
    );
    if (materialPhysics !== undefined && this._materialPhysics !== undefined) {
      this._materialPhysics.assertModelAssignmentValid(materialPhysics);
    }
    if (signal?.aborted) {
      throw new DOMException('Model loading was aborted.', 'AbortError');
    }
    const id = this._nextId++;
    const handle = new ModelHandle(
      this._bridge,
      { id, status: 'loading', revision: 0, ...configuration },
      signal,
      this._remove,
      (opts) => this.createFeatureTransformProgram({ ...opts, modelIds: [id] }),
      this._materialPhysics
    );
    this._models.set(id, handle);
    try {
      const snapshot = await this._bridge.requestModel({
        type: 'createModel',
        id,
        configuration,
        ...(group.id === 0 ? {} : { group }),
      });
      handle.adopt(snapshot);
      if (materialPhysics !== undefined && this._materialPhysics !== undefined) {
        await this._materialPhysics.setModelMaterialPhysics(id, materialPhysics);
      }
      return handle;
    } catch (error) {
      this._models.delete(id);
      handle.close(error);
      throw error;
    }
  }
  /**
   * @param options Same loading input as add().
   * @returns Handle once the real model GPU preparation is ready.
   * @throws Actual loading/preparation/cancellation failure.
   */
  async load(options: ModelOptions): Promise<ModelHandle> {
    const handle = await this.add(options);
    try {
      return await handle.readyPromise;
    } catch (error) {
      await handle.destroy();
      throw error;
    }
  }
  /**
   * Batch-apply incremental feature/primitive/component/model styles across one or more models in a single RPC.
   * Accepts ScenePickResult directly as target.
   */
  async setFeatureStyles(entries: readonly ModelFeatureStyleEntry[]): Promise<void> {
    this._bridge.requireLive();
    const normalized = readModelFeatureStyleEntries(entries);
    await this._bridge.request({ type: 'setModelFeatureStyles', entries: normalized });
  }
  /**
   * Clear style overrides for specific targets across models, or clear all model style overrides when omitted.
   */
  async clearFeatureStyles(targets?: readonly ModelStyleTarget[]): Promise<void> {
    this._bridge.requireLive();
    const normalized = targets === undefined ? undefined : readModelStyleTargets(targets);
    await this._bridge.request({
      type: 'clearModelFeatureStyles',
      ...(normalized === undefined ? {} : { targets: normalized }),
    });
  }
  /**
   * Configure or disable the GPU-driven per-feature explode effect across models (Nanite MZTT and static glTF).
   */
  async setExplodeEffect(options: ModelExplodeOptions | null): Promise<void> {
    this._bridge.requireLive();
    const normalized = readModelExplodeOptions(options);
    await this._bridge.request({ type: 'setModelExplodeEffect', options: normalized });
  }
  /**
   * Compile and activate a custom stateless WGSL FeatureTransformProgram on GPU (Nanite MZTT and static glTF).
   * Rejects with user-mapped WGSL line numbers if validation or native GPU compilation fails, leaving any prior program intact.
   */
  async createFeatureTransformProgram(
    options: FeatureTransformProgramOptions
  ): Promise<FeatureTransformProgramHandle> {
    this._bridge.requireLive();
    const normalized = readFeatureTransformProgramOptions(options);
    const id = this._nextProgramId++;
    await this._bridge.request({
      type: 'createModelFeatureTransformProgram',
      id,
      options: normalized,
    });
    const handle = new FeatureTransformProgramHandle(
      this._bridge,
      id,
      normalized.id,
      normalized.mode,
      normalized.uniformLayout,
      normalized.initialUniformBytes,
      normalized.originEcef,
      normalized.boundsPolicy,
      normalized.enabled,
      normalized.paused,
      this._removeProgram
    );
    this._programs.set(id, handle);
    return handle;
  }
  private _knownDestructionMaterials: { has(id: string): boolean } | undefined;

  /** @internal Connect destruction material registry so `fractureAt` / `fractureFeature` validate custom material IDs. */
  setKnownDestructionMaterials(registry: { has(id: string): boolean } | undefined): void {
    this._knownDestructionMaterials = registry;
  }

  /**
   * Fracture a specific model feature, primitive, or component target in real time (Resource Worker slicing + GPU rigid-body physics).
   */
  async fractureFeature(
    target: ModelStyleTarget,
    options?: FeatureFractureOptions
  ): Promise<FeatureFractureResult | null> {
    this._bridge.requireLive();
    const normalizedTargets = readModelStyleTargets([target]);
    const normalizedOptions = readFeatureFractureOptions(options, {
      knownMaterials: this._knownDestructionMaterials,
    });
    return await this._bridge.fractureModelFeature(normalizedTargets[0]!, normalizedOptions);
  }
  /**
   * Pick at normalized canvas coordinates (u, v) in [0, 1] and immediately fracture the hit primitive or shard
   * around the exact ray intersection point (supports secondary fracture on live shards).
   */
  async fractureAt(
    u: number,
    v: number,
    options?: FeatureFractureOptions
  ): Promise<FeatureFractureResult | null> {
    this._bridge.requireLive();
    if (
      typeof u !== 'number' ||
      !Number.isFinite(u) ||
      u < 0 ||
      u > 1 ||
      typeof v !== 'number' ||
      !Number.isFinite(v) ||
      v < 0 ||
      v > 1
    ) {
      throw new RangeError('fractureAt coordinates u/v must be finite numbers in [0, 1].');
    }
    const normalizedOptions = readFeatureFractureOptions(options, {
      knownMaterials: this._knownDestructionMaterials,
    });
    return await this._bridge.fractureModelAt(u, v, normalizedOptions);
  }
  /**
   * Clear all active fractures (or those belonging to one modelId) and restore hidden parent primitives.
   */
  async clearFractures(modelId?: number): Promise<void> {
    this._bridge.requireLive();
    if (modelId !== undefined && (!Number.isSafeInteger(modelId) || modelId < 1)) {
      throw new RangeError('modelId must be a positive safe integer.');
    }
    await this._bridge.request({
      type: 'clearModelFractures',
      ...(modelId === undefined ? {} : { modelId }),
    });
  }
  /**
   * Inspect live Scene Worker fracture pool counts, active shards, and auto-sleep status.
   */
  async inspectFractures(): Promise<FeatureFractureRuntimeSnapshot> {
    this._bridge.requireLive();
    return await this._bridge.inspectModelFractures();
  }
  /**
   * Upsert a live physics field (radial blast, vortex, directional wind, or gravity well)
   * evaluated directly inside the Resource Worker Rapier3D WASM rigid-body world.
   */
  async setPhysicsField(options: PhysicsFieldOptions): Promise<void> {
    this._bridge.requireLive();
    const field = readPhysicsFieldDesc(options);
    await this._bridge.request({ type: 'setPhysicsField', field });
  }
  /** Remove one active physics field by id. */
  async removePhysicsField(fieldId: number): Promise<void> {
    this._bridge.requireLive();
    if (!Number.isSafeInteger(fieldId) || fieldId < 1) {
      throw new RangeError('fieldId must be a positive safe integer.');
    }
    await this._bridge.request({ type: 'removePhysicsField', fieldId });
  }
  /** Remove all active physics fields. */
  async clearPhysicsFields(): Promise<void> {
    this._bridge.requireLive();
    await this._bridge.request({ type: 'clearPhysicsFields' });
  }
  /** Configure impact-driven automatic secondary fracturing thresholds and concurrency budgets. */
  async setImpactFractureConfig(options?: ImpactFractureOptions): Promise<void> {
    this._bridge.requireLive();
    const config = readImpactFractureConfig(options);
    await this._bridge.request({ type: 'setImpactFractureConfig', config });
  }
  /** Set world downward gravity magnitude in m/s² for rigid-body destruction (engine default 9.81). */
  async setPhysicsGravity(gravity: number): Promise<void> {
    this._bridge.requireLive();
    if (typeof gravity !== 'number' || !Number.isFinite(gravity) || gravity < 0 || gravity > 100) {
      throw new RangeError('gravity must be a finite number in [0, 100] m/s².');
    }
    await this._bridge.request({ type: 'setPhysicsGravity', gravity });
  }
  /** Switch active destruction physics backend between `'gpu'` (GPU Compute default) and `'wasm-rapier'`. */
  async setPhysicsBackend(backend: FracturePhysicsBackendMode): Promise<void> {
    this._bridge.requireLive();
    if (backend !== 'gpu' && backend !== 'wasm-rapier') {
      throw new TypeError(
        `Unsupported physics backend: ${String(backend)}. Expected 'gpu' or 'wasm-rapier'.`
      );
    }
    await this._bridge.request({ type: 'setPhysicsBackend', backend });
  }
  /**
   * @internal
   * @returns No value; Viewer teardown releases all local listeners without a model-by-model RPC storm.
   */
  destroy(): void {
    this._bridge.removeEventListener('modelState', this._onState);
    this._bridge.removeEventListener('error', this._onError);
    for (const handle of this._models.values()) {
      handle.close(new Error('Viewer was destroyed.'));
    }
    this._models.clear();
    for (const program of this._programs.values()) {
      program.close();
    }
    this._programs.clear();
  }
  /**
   * @private Only current handles consume asynchronous state; a removed model cannot be resurrected by a late event.
   */
  private readonly _onState = (event: Event): void => {
    const state = (event as CustomEvent<ModelSnapshot>).detail;
    this._models.get(state.id)?.adopt(state);
  };
  /**
   * @private Actual channel faults settle pending model readiness even when no control request remains.
   */
  private readonly _onError = (event: Event): void => {
    const error = (event as ErrorEvent).error;
    for (const handle of this._models.values()) {
      handle.close(error);
    }
  };
  /**
   * @private A successful removal acknowledgement drops the main collection identity.
   */
  private readonly _remove = (id: number): void => {
    this._models.delete(id);
    this._materialPhysics?.onModelDestroyed(id);
  };
  private readonly _removeProgram = (id: number): void => {
    this._programs.delete(id);
  };
}
