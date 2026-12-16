import { readModelTransformPatch } from '../shared/protocol/ModelProtocol.js';
import type { ModelSnapshot } from '../shared/protocol/ModelProtocol.js';
import type { FeatureTransformProgramOptions } from '../shared/protocol/FeatureTransformProgramProtocol.js';
import {
  readModelExplodeOptions,
  readModelFeatureStyleEntries,
  readModelStyleTargets,
  type ModelExplodeOptions,
  type ModelFeatureStyleEntry,
  type ModelStyleTarget,
} from '../shared/protocol/ModelStyleProtocol.js';
import type { Matrix4 } from '@cesium/core';
import type {
  MaterialPhysicsDomain,
  ModelFeatureMaterialPhysicsEntry,
  ModelMaterialPhysicsAssignment,
  ModelMaterialPhysicsSnapshot,
} from '../shared/physics/MaterialPhysicsProtocol.js';
import type { FeatureTransformProgramHandle } from './FeatureTransformProgramHandle.js';
import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';
import type { MaterialPhysicsRegistryHandle } from './physics/MaterialPhysicsRegistryHandle.js';

/** Stable main-thread model identity; all authoritative geometry/GPU state remains in Scene Worker. */
export class ModelHandle {
  readonly id: number;
  readonly readyPromise: Promise<ModelHandle>;
  private readonly _bridge: SceneWorkerClient;
  private readonly _signal: AbortSignal | undefined;
  private readonly _removed: (id: number) => void;
  private readonly _createProgram:
    | ((options: Omit<FeatureTransformProgramOptions, 'modelIds'>) => Promise<FeatureTransformProgramHandle>)
    | undefined;
  private readonly _materialPhysics: MaterialPhysicsRegistryHandle | undefined;
  private _snapshot: ModelSnapshot;
  private _resolveReady: ((handle: ModelHandle) => void) | undefined;
  private _rejectReady: ((error: unknown) => void) | undefined;
  private _destroying: Promise<ModelSnapshot> | undefined;

  /**
   * @internal
   * @param bridge Viewer channel.
   * @param initial Prepared loading mirror.
   * @param signal Local loading cancellation only.
   * @param removed Collection lifetime callback.
   */
  constructor(
    bridge: SceneWorkerClient,
    initial: ModelSnapshot,
    signal: AbortSignal | undefined,
    removed: (id: number) => void,
    createProgram?: (
      options: Omit<FeatureTransformProgramOptions, 'modelIds'>
    ) => Promise<FeatureTransformProgramHandle>,
    materialPhysics?: MaterialPhysicsRegistryHandle
  ) {
    this._bridge = bridge;
    this.id = initial.id;
    this._snapshot = initial;
    this._signal = signal;
    this._removed = removed;
    this._createProgram = createProgram;
    this._materialPhysics = materialPhysics;
    this.readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });
    // add() deliberately permits observing a loading handle without awaiting readiness immediately.
    void this.readyPromise.catch(_observeReadyFailure);
    signal?.addEventListener('abort', this._onAbort, { once: true });
  }
  /**
   * @returns Most recent explicit/terminal mirror without an RPC.
   * @throws Closed/faulted Viewer.
   */
  getSnapshot(): ModelSnapshot {
    this._bridge.requireLive();
    return this._snapshot;
  }
  /**
   * @param patch New affine geographic matrix, scale and/or show; omitted fields retain their values.
   * @returns Updated authoritative mirror.
   * @throws Invalid input, unavailable model or Worker failure.
   */
  async configure(patch: {
    readonly modelMatrix?: Matrix4 | readonly number[];
    readonly scale?: number;
    readonly show?: boolean;
  }): Promise<ModelSnapshot> {
    this._bridge.requireLive();
    const result = await this._bridge.requestModel({
      type: 'configureModel',
      id: this.id,
      patch: readModelTransformPatch(patch),
    });
    this.adopt(result);
    return this._snapshot;
  }
  /**
   * Apply incremental style patches (show, color, alpha, highlight, outline) to targets within this model.
   * Accepts direct ScenePickResult hits as well as explicit feature, primitive, component, or model targets.
   * @param entries Non-empty array of target + patch (or null to clear that target).
   * @throws TypeError/RangeError for malformed entries or mismatched modelId, or Worker/channel failure.
   */
  async setFeatureStyles(entries: readonly ModelFeatureStyleEntry[]): Promise<void> {
    this._bridge.requireLive();
    const normalized = readModelFeatureStyleEntries(entries, this.id);
    await this._bridge.request({ type: 'setModelFeatureStyles', entries: normalized });
  }
  /**
   * Clear style overrides on specific targets within this model, or clear all overrides on this model when omitted.
   * @param targets Optional targets to clear; omit to clear all styles belonging to this model.
   * @throws TypeError/RangeError for malformed targets or Worker/channel failure.
   */
  async clearFeatureStyles(targets?: readonly ModelStyleTarget[]): Promise<void> {
    this._bridge.requireLive();
    const normalized = targets === undefined ? undefined : readModelStyleTargets(targets, this.id);
    await this._bridge.request({
      type: 'clearModelFeatureStyles',
      modelId: this.id,
      ...(normalized === undefined ? {} : { targets: normalized }),
    });
  }
  /**
   * Assign physical stress/interaction material(s) to this model (strictly separate from PBR rendering styles).
   * Accepts a registered/built-in preset ID (e.g. `'reinforcedConcrete'`, `'water'`), an inline domain-tagged parameter object
   * (`{ domain: 'rigidBody', properties: { ... } }`), a class map (`{ translucent: 'temperedGlass', opaque: 'concrete' }`),
   * or `null` to clear all model-level overrides. Assignments are isolated per physical domain.
   */
  async setMaterialPhysics(materialPhysics: ModelMaterialPhysicsAssignment | null): Promise<void> {
    this._bridge.requireLive();
    if (this._materialPhysics === undefined) {
      throw new Error('ModelHandle is not attached to a Scene MaterialPhysicsRegistryHandle.');
    }
    await this._materialPhysics.setModelMaterialPhysics(this.id, materialPhysics);
  }
  /**
   * Batch-assign or clear (`null`) component- or feature-level physical materials scoped to this model
   * (no manual `modelId` required; ideal for BIM metadata plugins).
   */
  async setFeatureMaterialPhysics(entries: readonly ModelFeatureMaterialPhysicsEntry[]): Promise<void> {
    this._bridge.requireLive();
    if (this._materialPhysics === undefined) {
      throw new Error('ModelHandle is not attached to a Scene MaterialPhysicsRegistryHandle.');
    }
    await this._materialPhysics.setModelFeatureMaterialPhysics(this.id, entries);
  }
  /** Synchronously inspect physical materials currently assigned to this model (defaults to `'rigidBody'` domain). */
  getMaterialPhysics(domain: MaterialPhysicsDomain = 'rigidBody'): ModelMaterialPhysicsSnapshot {
    this._bridge.requireLive();
    if (this._materialPhysics === undefined) {
      return Object.freeze({
        modelId: this.id,
        domain,
        domains: Object.freeze([]),
        defaultMaterial: undefined,
        translucentMaterial: undefined,
        opaqueMaterial: undefined,
        featureRuleCount: 0,
      });
    }
    return this._materialPhysics.getModelMaterialPhysics(this.id, domain);
  }
  /** Clear physical material overrides belonging to this model (optionally scoped to one `domain`; omit to clear all domains). */
  async clearMaterialPhysics(domain?: MaterialPhysicsDomain): Promise<void> {
    this._bridge.requireLive();
    if (this._materialPhysics === undefined) {
      return;
    }
    await this._materialPhysics.clearModelMaterialPhysics(this.id, domain);
  }
  /**
   * Configure or disable the GPU-driven per-feature explode effect scoped to this model.
   */
  async setExplodeEffect(options: Omit<ModelExplodeOptions, 'modelIds'> | null): Promise<void> {
    this._bridge.requireLive();
    const normalized = options === null ? null : readModelExplodeOptions(options, this.id);
    await this._bridge.request({
      type: 'setModelExplodeEffect',
      options: normalized === null ? readModelExplodeOptions({ enabled: false }, this.id) : normalized,
    });
  }
  /**
   * Compile and activate a custom stateless GPU FeatureTransformProgram scoped to this model.
   */
  async createFeatureTransformProgram(
    options: Omit<FeatureTransformProgramOptions, 'modelIds'>
  ): Promise<FeatureTransformProgramHandle> {
    this._bridge.requireLive();
    if (this._createProgram === undefined) {
      throw new Error('ModelHandle is not attached to a ModelCollectionHandle.');
    }
    return this._createProgram(options);
  }
  /**
   * @returns Explicit Worker model state.
   * @throws Closed/faulted/deleted ownership.
   */
  async inspect(): Promise<ModelSnapshot> {
    const result = await this._bridge.requestModel({ type: 'inspectModel', id: this.id });
    this.adopt(result);
    return this._snapshot;
  }
  /**
   * @returns Terminal model state after its real resource owner retires.
   * @throws Worker/channel failure.
   */
  destroy(): Promise<ModelSnapshot> {
    if (this._destroying !== undefined) {
      return this._destroying;
    }
    this._rejectLoading(new DOMException('Model loading was aborted.', 'AbortError'));
    this._destroying = this._destroyRemote();
    return this._destroying;
  }
  /**
   * @internal
   * @param snapshot Already-admitted model reply/event; older loading ACKs cannot undo a completed load.
   * @returns No value.
   */
  adopt(snapshot: ModelSnapshot): void {
    if (snapshot.revision < this._snapshot.revision) {
      return;
    }
    this._snapshot = snapshot;
    if (snapshot.status === 'ready') {
      this._signal?.removeEventListener('abort', this._onAbort);
      this._resolveReady?.(this);
      this._resolveReady = undefined;
      this._rejectReady = undefined;
    } else if (snapshot.status === 'failed') {
      const error = new Error(snapshot.error!.message);
      error.name = snapshot.error!.name;
      this._rejectLoading(error);
    } else if (snapshot.status === 'destroyed') {
      this._rejectLoading(new DOMException('Model loading was aborted.', 'AbortError'));
    }
  }
  /**
   * @internal
   * @param reason Actual Viewer shutdown/channel failure.
   * @returns No value; removes local loading listeners and settles readiness.
   */
  close(reason: unknown): void {
    this._rejectLoading(reason);
  }
  /**
   * @private Settle loading ownership once; callers can still explicitly remove a failed model handle.
   */
  private _rejectLoading(error: unknown): void {
    this._signal?.removeEventListener('abort', this._onAbort);
    this._rejectReady?.(error);
    this._resolveReady = undefined;
    this._rejectReady = undefined;
  }
  /**
   * @private Removal acknowledgement carries the actual destroyed state; local cancellation never releases remote credits early.
   */
  private async _destroyRemote(): Promise<ModelSnapshot> {
    const snapshot = await this._bridge.requestModel({ type: 'destroyModel', id: this.id });
    this.adopt(snapshot);
    this._removed(this.id);
    return this._snapshot;
  }
  /**
   * @private Native local AbortSignal is translated into one explicit removal; no callback/signal is cloned to Worker.
   */
  private readonly _onAbort = (): void => {
    void this.destroy().catch((error) =>
      this._bridge.dispatchEvent(
        new ErrorEvent('error', { message: error instanceof Error ? error.message : String(error), error })
      )
    );
  };
}
/**
 * @private Readiness failure is also observable on the public Promise; avoid an unrelated unhandled event for add-only callers.
 */
function _observeReadyFailure(): void {}
