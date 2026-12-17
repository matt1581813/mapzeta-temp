import { Cartesian3, Matrix4 } from '@cesium/core';
import type { NormalizedModelStyleTarget } from '../../../shared/protocol/ModelStyleProtocol.js';
import type {
  FeatureFractureResult,
  FeatureFractureRuntimeSnapshot,
  FracturePhysicsBackendMode,
  NormalizedFeatureFractureOptions,
} from '../../../shared/protocol/FeatureFractureProtocol.js';
import {
  deriveDestructionPhysics,
  DestructionMaterialStore,
  type DestructionMaterialSyncPayload,
} from '../../../shared/destruction/DestructionMaterialProtocol.js';
import type { ScenePickResult } from '../../../shared/data/ScenePick.js';
import type {
  BatchFractureVolumeResult,
  NormalizedBatchFractureVolumeOptions,
  NormalizedDestructionVolumeQuery,
  SpatialFeatureCandidate,
} from '../../../shared/destruction/DestructionVolumeProtocol.js';
import type {
  NormalizedImpactFractureConfig,
  NormalizedPhysicsFieldDesc,
} from '../../../shared/fields/FieldTypes.js';
import { ImpactAutoFractureScheduler } from '../../../shared/rigidBody/ImpactDamageRules.js';
import type { RbImpactOut } from '../../../shared/protocol/RigidBodyProtocol.js';
import type { RigidBodyWorldFrame } from '../../../shared/rigidBody/RigidBodyFrame.js';
import {
  DestructionCommitController,
  type DestructionCommitToken,
} from '../../pipeline/DestructionCommit.js';
import type { PreparedNaniteDestructionMask } from '../virtualGeometry/unified/NaniteStyleController.js';
import type { NaniteUnifiedRuntime } from '../virtualGeometry/unified/NaniteUnifiedRuntime.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';
import type { GltfStyleController } from '../model/GltfStyleController.js';
import type { ModelInstance } from '../model/ModelCollectionTypes.js';
import type {
  FeatureFractureRuntime,
  FractureMountDescriptor,
  MountedFracture,
} from './FeatureFractureRuntime.js';
import type { GpuShatterPass } from './GpuShatterPass.js';
import type { RigidBodySimulationClient } from '../rigidBody/RigidBodySimulationClient.js';
import {
  computeInsetCoreProxyAabb,
  StaticColliderSync,
  type StaticProxyAabb,
  type StaticProxyModelInput,
} from '../rigidBody/StaticColliderSync.js';
import {
  createSceneAnchorFrame,
  decodeModelSpatialFeatures,
  SpatialFeatureIndex,
  spatialFeatureKey,
} from '../rigidBody/SpatialFeatureIndex.js';
import {
  fractureGltfTarget,
  fractureMzttTarget,
  fractureSecondaryShard,
  type FractureExecutorContext,
} from './ModelFractureExecutors.js';

interface DestructionMaskOwner {
  readonly target: NormalizedModelStyleTarget;
  readonly nanite: PreparedNaniteDestructionMask | undefined;
}

/** Narrow host bridge from ModelCollection to ModelDestructionCoordinator (zero cycles). */
export interface ModelDestructionHost {
  readonly closed: boolean;
  readonly resources: ResourceClient;
  readonly instances: ReadonlyMap<number, ModelInstance>;
  readonly unified: NaniteUnifiedRuntime | undefined;
  readonly gltfStyles: GltfStyleController;
  readonly fractureRuntime: FeatureFractureRuntime;
  readonly rigidBodyClient: RigidBodySimulationClient;
  readonly gpuShatterPass: GpuShatterPass | undefined;
  getModel(id: number): ModelInstance;
  ensureGlassOit(withUnifiedGlass: boolean): Promise<void>;
  registerGeometryWork(): void;
  bumpDrawsRevision(): void;
  markGltfStyleMutated(): void;
}

/**
 * Coordinates feature/volume/secondary fracture transactions, spatial feature indexing,
 * destruction mask ownership, static building-core colliders, physics fields, destruction material
 * synchronization, and impact-driven auto secondary fracture scheduling on behalf of ModelCollection.
 */
export class ModelDestructionCoordinator {
  private readonly _staticColliders = new StaticColliderSync();
  private readonly _spatialIndex = new SpatialFeatureIndex();
  private readonly _spatialIndexLoading = new Map<number, Promise<void>>();
  private readonly _destroyedSpatialKeys = new Set<string>();
  private readonly _collapseTimers = new Set<ReturnType<typeof setTimeout>>();
  private _collapseEpoch = 0;
  private readonly _impactScheduler = new ImpactAutoFractureScheduler();
  private readonly _materialStore = new DestructionMaterialStore();
  private _autoSecondaryFractures = 0;
  private readonly _destructionCommit = new DestructionCommitController();
  private readonly _destructionOwners = new Map<NormalizedModelStyleTarget, DestructionMaskOwner>();
  private _pendingMaskTouchedOpaque = false;
  private _pendingMaskTouchedGltf = false;
  private readonly _executorCtx: FractureExecutorContext;

  constructor(private readonly _host: ModelDestructionHost) {
    const self = this;
    this._executorCtx = {
      resources: _host.resources,
      instances: _host.instances,
      get unified() {
        return _host.unified;
      },
      gltfStyles: _host.gltfStyles,
      fractureRuntime: _host.fractureRuntime,
      materialStore: this._materialStore,
      destructionCommit: this._destructionCommit,
      ensureGlassOit: (withUnifiedGlass) => _host.ensureGlassOit(withUnifiedGlass),
      enqueueFracture: (token, desc, prepared, expectedParentFractureId) =>
        self._enqueueFracture(token, desc, prepared, expectedParentFractureId),
    };
  }

  /** Inspect live Scene Worker fracture pool, active shards, and auto-sleep status. */
  inspectFractures(): FeatureFractureRuntimeSnapshot {
    const snap = this._host.fractureRuntime.inspect();
    return {
      ...snap,
      autoSecondaryFractures: this._autoSecondaryFractures,
      staticProxyCount: snap.staticProxyCount ?? this._staticColliders.count,
    };
  }

  /** Upsert a live physics field (radial blast, vortex, wind, gravity well) acting on rigid-body shards. */
  setPhysicsField(field: NormalizedPhysicsFieldDesc): void {
    if (this._host.closed) {
      throw new Error('Model collection is destroyed.');
    }
    this._host.fractureRuntime.upsertPhysicsField(field);
  }

  /** Remove one active physics field by id. */
  removePhysicsField(fieldId: number): void {
    if (this._host.closed) {
      return;
    }
    this._host.fractureRuntime.removePhysicsField(fieldId);
  }

  /** Remove all active physics fields. */
  clearPhysicsFields(): void {
    if (this._host.closed) {
      return;
    }
    this._host.fractureRuntime.clearPhysicsFields();
  }

  /** Configure impact-driven automatic secondary fracturing thresholds and rate limits. */
  setImpactFractureConfig(config: NormalizedImpactFractureConfig): void {
    if (this._host.closed) {
      throw new Error('Model collection is destroyed.');
    }
    this._impactScheduler.setConfig(config);
    this._syncImpactPreFilter();
  }

  /** Apply authoritative main-thread destruction material registry & binding sync (zero per-frame IPC). */
  syncDestructionMaterials(payload: DestructionMaterialSyncPayload): void {
    if (this._host.closed) {
      return;
    }
    if (!this._materialStore.applySyncPayload(payload)) {
      return;
    }
    this._syncImpactPreFilter();
    this.syncGpuShatterMaterialTable();
    const frame = this._host.fractureRuntime.worldFrame;
    if (frame !== undefined) {
      this.syncStaticColliders(frame);
    }
  }

  syncGpuShatterMaterialTable(): void {
    const pass = this._host.gpuShatterPass;
    if (pass === undefined) {
      return;
    }
    pass.uploadMaterialTable(this._materialStore.packGpuTable());
  }

  private _syncImpactPreFilter(): void {
    const cfg = this._impactScheduler.config;
    const matMin = this._materialStore.computeMinSecondaryImpulse();
    const minImp = Math.min(cfg.glassMinImpulse, cfg.solidMinImpulse, matMin);
    this._host.fractureRuntime.setImpactPreFilter(minImp, cfg.minClosingSpeed);
  }

  /** Set world downward gravity magnitude in m/s² for rigid-body fracture simulation (default 9.81). */
  setPhysicsGravity(gravity: number): void {
    if (this._host.closed) {
      throw new Error('Model collection is destroyed.');
    }
    this._host.fractureRuntime.setGravity(gravity);
  }

  /**
   * Switch active destruction physics backend between `'gpu'` (full-featured native refresh-rate GPU
   * Compute solver, default) and `'wasm-rapier'` (Resource Worker Rapier3D WASM rigid-body solver).
   * Clears any in-flight fractures cleanly before switching so state never mixes across backends.
   */
  async setPhysicsBackend(backend: FracturePhysicsBackendMode): Promise<void> {
    if (this._host.closed) {
      throw new Error('Model collection is destroyed.');
    }
    if (this._host.fractureRuntime.physicsMode === backend) {
      return;
    }
    await this.clearFractures();
    this._host.fractureRuntime.setPhysicsBackend(backend);
  }

  /** Apply pending transactional fracture mounts & masks for the current frame encode step. */
  applyPendingForFrame(): boolean {
    const applied = this._destructionCommit.applyPendingForFrame();
    if (applied) {
      if (this._pendingMaskTouchedOpaque) {
        this._host.bumpDrawsRevision();
        this._pendingMaskTouchedOpaque = false;
      }
      if (this._pendingMaskTouchedGltf) {
        this._host.markGltfStyleMutated();
        this._pendingMaskTouchedGltf = false;
      }
    }
    return applied;
  }

  settle(submitted: boolean): void {
    this._destructionCommit.settle(submitted);
  }

  /** Clean up destruction state owned by a model being removed. */
  onModelRemoved(id: number): void {
    this._destructionCommit.invalidate(id);
    this._host.fractureRuntime.clear(id);
    this._staticColliders.removeModel(this._host.rigidBodyClient, id);
    this._spatialIndex.removeModel(id);
    this._spatialIndexLoading.delete(id);
    this._clearDestructionOwners(id);
  }

  /** First phase of ModelCollection.destroy(): cancel commits and release owned masks immediately. */
  beginDestroy(): void {
    this._destructionCommit.destroy();
    this._clearDestructionOwners();
  }

  /** Final phase of ModelCollection.destroy() after GPU runtimes have torn down. */
  finishDestroy(): void {
    this._collapseEpoch++;
    for (const t of this._collapseTimers) {
      clearTimeout(t);
    }
    this._collapseTimers.clear();
    this._destroyedSpatialKeys.clear();
    this._spatialIndex.clear();
    this._spatialIndexLoading.clear();
    this._impactScheduler.reset();
    this._staticColliders.reset();
  }

  /** Lazily ensure MZFT v3 spatial feature bounds are indexed for all matching ready models. */
  private async _ensureSpatialIndex(modelIds?: readonly number[]): Promise<void> {
    const filter = modelIds !== undefined ? new Set(modelIds) : undefined;
    const tasks: Promise<void>[] = [];
    for (const entry of this._host.instances.values()) {
      if (entry.status !== 'ready' || entry.mztt === undefined) {
        continue;
      }
      if (filter !== undefined && !filter.has(entry.id)) {
        continue;
      }
      if (this._spatialIndex.hasModel(entry.id)) {
        continue;
      }
      let loading = this._spatialIndexLoading.get(entry.id);
      if (loading === undefined) {
        const ctx = this._host.unified?.getFractureTileContext(entry.id);
        if (ctx === undefined) {
          // Tile GPU residency is still mounting asynchronously; retry on the next query without
          // poisoning the spatial index with an empty entry.
          continue;
        }
        if (ctx.featureDescriptor === undefined) {
          this._spatialIndex.setModelFeatures(entry.id, []);
          continue;
        }
        const desc = ctx.featureDescriptor;
        const comps = ctx.components.map((c, idx) => ({
          component: idx,
          geometry: c.geometry,
          blend: c.blend,
          matrix: c.matrix,
        }));
        const modelId = entry.id;
        loading = this._host.resources
          .requestNativeStream({ action: 'readFeatureBounds', ...desc })
          .promise.then((reply) => {
            if (this._host.closed || !this._host.instances.has(modelId)) {
              return;
            }
            if (reply.kind === 'featureBounds' && reply.bounds.hasFeatureBounds) {
              this._spatialIndex.setModelFeatures(
                modelId,
                decodeModelSpatialFeatures(modelId, reply.bounds, comps)
              );
            } else {
              this._spatialIndex.setModelFeatures(modelId, []);
            }
          })
          .catch(() => {
            // Do not permanently poison the spatial index on transient read errors.
          })
          .finally(() => {
            this._spatialIndexLoading.delete(modelId);
          });
        this._spatialIndexLoading.set(modelId, loading);
      }
      tasks.push(loading);
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private _getSceneAnchorFrame(): RigidBodyWorldFrame {
    const centers: Cartesian3[] = [];
    for (const entry of this._host.instances.values()) {
      if (entry.status === 'ready' && entry.bounds !== undefined) {
        centers.push(entry.bounds.center);
      }
    }
    return createSceneAnchorFrame(centers, this._host.fractureRuntime.worldFrame);
  }

  /** Query intact building features inside a 3D sphere, cylinder, or horizontal slab volume. */
  async queryFeaturesInVolume(
    query: NormalizedDestructionVolumeQuery
  ): Promise<readonly SpatialFeatureCandidate[]> {
    if (this._host.closed) {
      throw new Error('Model collection is destroyed.');
    }
    await this._ensureSpatialIndex(query.modelIds);
    if (this._host.closed) {
      return [];
    }
    const frame = this._getSceneAnchorFrame();
    return this._spatialIndex.queryVolume(query, frame, this._destroyedSpatialKeys);
  }

  /**
   * Batch-fracture architectural features inside a 3D volume, optionally triggering a physics field
   * (e.g. artillery blast) and evaluating local structural support collapse.
   */
  async fractureInVolume(options: NormalizedBatchFractureVolumeOptions): Promise<BatchFractureVolumeResult> {
    if (this._host.closed) {
      throw new Error('Model collection is destroyed.');
    }
    await this._ensureSpatialIndex(options.query.modelIds);
    if (this._host.closed) {
      return { matched: 0, fractured: 0, totalPieces: 0, collapseScheduled: 0, results: [] };
    }
    const frame = this._getSceneAnchorFrame();
    const detail = this._spatialIndex.queryVolumeDetailed(
      options.query,
      frame,
      this._destroyedSpatialKeys,
      2
    );
    // Opt-in physical interaction: geometry without any assigned physical material does not fracture.
    const candidates = detail.candidates.filter(
      (cand) =>
        this._materialStore.resolve({
          explicitMaterial: options.fracture.material,
          modelId: cand.modelId,
          component: cand.component,
          ...(cand.featureId === undefined ? {} : { featureId: cand.featureId }),
          translucent: cand.translucent,
        }) !== undefined
    );
    const targetLimit = Math.min(detail.selectedCount, candidates.length);
    const matchedPhysicsCount =
      candidates.length === detail.candidates.length ? detail.totalMatched : candidates.length;
    if (candidates.length === 0 || targetLimit === 0 || this._host.closed) {
      if (options.field !== undefined && !this._host.closed) {
        this.setPhysicsField(options.field);
      }
      return {
        matched: matchedPhysicsCount,
        fractured: 0,
        totalPieces: 0,
        collapseScheduled: 0,
        results: [],
      };
    }

    const epoch = this._collapseEpoch;
    const results: FeatureFractureResult[] = [];
    const fracturedCandidates: SpatialFeatureCandidate[] = [];
    let totalPieces = 0;

    // Limit parallel Resource Worker slicing batches to keep UI/frame latency crisp.
    const concurrency = 4;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (
        cursor < candidates.length &&
        results.length < targetLimit &&
        !this._host.closed &&
        this._collapseEpoch === epoch
      ) {
        const cand = candidates[cursor++]!;
        const sKey = spatialFeatureKey(cand.modelId, cand.set, cand.localId, cand.featureId);
        if (this._destroyedSpatialKeys.has(sKey)) {
          continue;
        }
        this._destroyedSpatialKeys.add(sKey);
        try {
          const res = await this.fractureFromPick(
            {
              kind: 'mztt',
              modelId: cand.modelId,
              component: cand.component,
              geometry: cand.geometry,
              ...(cand.featureId === undefined ? {} : { featureId: cand.featureId }),
            },
            undefined,
            options.fracture,
            { set: cand.set, localId: cand.localId }
          );
          if (res !== null) {
            results.push(res);
            fracturedCandidates.push(cand);
            totalPieces += res.pieceCount;
          } else {
            this._destroyedSpatialKeys.delete(sKey);
          }
        } catch (error: unknown) {
          this._destroyedSpatialKeys.delete(sKey);
          if (!this._host.closed) {
            console.warn('[MapZeta ModelCollection] fractureInVolume candidate failed:', error);
          }
        }
      }
    };

    const workers: Promise<void>[] = [];
    const laneCount = Math.min(concurrency, candidates.length);
    for (let i = 0; i < laneCount; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    if (this._host.closed || this._collapseEpoch !== epoch) {
      return {
        matched: matchedPhysicsCount,
        fractured: results.length,
        totalPieces,
        collapseScheduled: 0,
        results,
      };
    }

    if (options.field !== undefined) {
      this.setPhysicsField(options.field);
    }

    // Optional local structural support collapse (Chaos strain / anchor loss cascade).
    // Filter fractured seeds by resolved material `loadBearing` so non-structural curtain glass never collapses core columns.
    let collapseScheduled = 0;
    if (options.triggerSupportCollapse && fracturedCandidates.length > 0) {
      const loadBearingSeeds = fracturedCandidates.filter((cand) => {
        const snap = this._materialStore.resolve({
          explicitMaterial: options.fracture.material,
          modelId: cand.modelId,
          component: cand.component,
          ...(cand.featureId === undefined ? {} : { featureId: cand.featureId }),
          translucent: cand.translucent,
        });
        return snap !== undefined && deriveDestructionPhysics(snap).loadBearing;
      });
      const collapsePlan =
        loadBearingSeeds.length > 0
          ? this._spatialIndex.computeSupportCollapse(
              loadBearingSeeds,
              frame,
              this._destroyedSpatialKeys,
              options.maxCollapseTargets
            )
          : [];
      collapseScheduled = collapsePlan.length;
      for (let i = 0; i < collapsePlan.length; i++) {
        const { candidate, schedule } = collapsePlan[i]!;
        const cKey = spatialFeatureKey(
          candidate.modelId,
          candidate.set,
          candidate.localId,
          candidate.featureId
        );
        const timer = setTimeout(() => {
          this._collapseTimers.delete(timer);
          if (this._host.closed || this._collapseEpoch !== epoch || this._destroyedSpatialKeys.has(cKey)) {
            return;
          }
          this._destroyedSpatialKeys.add(cKey);
          const collapseOpts: NormalizedFeatureFractureOptions = {
            ...options.fracture,
            pieceCount: Math.max(4, Math.min(12, Math.round(options.fracture.pieceCount * 0.5))),
            ...(options.fracture.fractureDensity === undefined
              ? {}
              : {
                  fractureDensity: Math.max(0.08, Math.min(0.45, options.fracture.fractureDensity * 0.5)),
                }),
            impulse: Math.min(4.5, options.fracture.impulse * 0.25),
            angularImpulse: Math.min(5, options.fracture.angularImpulse * 0.35),
          };
          void this.fractureFromPick(
            {
              kind: 'mztt',
              modelId: candidate.modelId,
              component: candidate.component,
              geometry: candidate.geometry,
              ...(candidate.featureId === undefined ? {} : { featureId: candidate.featureId }),
            },
            undefined,
            collapseOpts,
            { set: candidate.set, localId: candidate.localId }
          ).then((res) => {
            if (res === null) {
              this._destroyedSpatialKeys.delete(cKey);
            }
          });
        }, schedule.cascadeDelayMs);
        this._collapseTimers.add(timer);
      }
    }

    return {
      matched: matchedPhysicsCount,
      fractured: results.length,
      totalPieces,
      collapseScheduled,
      results,
    };
  }

  syncStaticColliders(frame: RigidBodyWorldFrame): void {
    const models: StaticProxyModelInput[] = [];
    const gpuBoxes: StaticProxyAabb[] = [];
    for (const entry of this._host.instances.values()) {
      if (
        entry.status !== 'ready' ||
        entry.bounds === undefined ||
        !this._materialStore.hasModelPhysics(entry.id, 'all')
      ) {
        continue;
      }
      models.push({
        modelId: entry.id,
        boundsCenterEcef: entry.bounds.center,
        boundsRadius: entry.bounds.radius,
      });
      const box = computeInsetCoreProxyAabb(frame, entry.bounds.center, entry.bounds.radius, entry.id);
      if (box !== undefined) {
        gpuBoxes.push(box);
      }
    }
    this._host.fractureRuntime.setGpuStaticBoxes(gpuBoxes);
    if (this._host.fractureRuntime.physicsMode === 'wasm-rapier') {
      this._staticColliders.syncModels(this._host.rigidBodyClient, frame, models);
    }
  }

  handleRigidBodyImpacts(impacts: readonly RbImpactOut[]): void {
    if (this._host.closed || !this._host.fractureRuntime.hasActiveFractures) {
      return;
    }
    const snap = this._host.fractureRuntime.inspect();
    const candidates = this._impactScheduler.selectCandidates(
      impacts,
      (slot) => this._host.fractureRuntime.getPieceImpactMetadata(slot),
      snap.totalPieces,
      performance.now()
    );
    if (candidates.length === 0) {
      return;
    }
    const frame = this._host.fractureRuntime.worldFrame;
    const maxLevel = this._impactScheduler.config.maxAutoFractureLevel;

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]!;
      const slot = cand.piece.globalPieceIndex;
      let impactPointEcef: readonly [number, number, number] | undefined;
      if (frame !== undefined) {
        const pt = Matrix4.multiplyByPoint(
          frame.enuToEcef,
          new Cartesian3(cand.impactPointSim[0], cand.impactPointSim[1], cand.impactPointSim[2]),
          new Cartesian3()
        );
        impactPointEcef = [pt.x, pt.y, pt.z];
      }
      const autoAllowSecondary =
        cand.piece.resolvedMaterial?.allowSecondaryFracture ?? cand.piece.allowSecondaryFracture ?? true;
      const autoOptions: NormalizedFeatureFractureOptions = {
        pattern: 'auto',
        material: cand.piece.material ?? (cand.piece.translucent ? 'glass' : 'concrete'),
        pieceCount:
          cand.piece.resolvedMaterial?.fractureType === 'radial' || cand.piece.translucent ? 6 : 5,
        impulse: Math.min(10, Math.max(2.5, cand.closingSpeed * 0.35)),
        angularImpulse: Math.min(14, Math.max(3, cand.closingSpeed * 0.45)),
        gravity: this._host.fractureRuntime.gravity,
        ...(impactPointEcef === undefined ? {} : { impactPoint: impactPointEcef }),
        allowSecondaryFracture: autoAllowSecondary,
        maxFractureLevel: maxLevel,
        ...(cand.piece.resolvedMaterial === undefined
          ? {}
          : { resolvedMaterial: cand.piece.resolvedMaterial }),
      };
      void this.fractureFromPick(
        {
          kind: 'fracture',
          modelId: cand.piece.modelId,
          fractureId: cand.piece.fractureId,
          pieceId: slot,
        },
        undefined,
        autoOptions
      )
        .then((res) => {
          if (res !== null) {
            this._autoSecondaryFractures++;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this._impactScheduler.completeJob(slot);
        });
    }
  }

  /** Revoke outstanding fracture requests and clear only runtime-owned masks. */
  async clearFractures(modelId?: number): Promise<void> {
    if (this._host.closed) {
      return;
    }

    this._destructionCommit.invalidate(modelId);
    this._host.fractureRuntime.clear(modelId);
    this._impactScheduler.reset();
    if (modelId === undefined) {
      this._collapseEpoch++;
      for (const t of this._collapseTimers) {
        clearTimeout(t);
      }
      this._collapseTimers.clear();
      this._destroyedSpatialKeys.clear();
      this._staticColliders.reset();
      this._autoSecondaryFractures = 0;
      this._materialStore.reclaimRetiredSlots();
    } else {
      this._staticColliders.removeModel(this._host.rigidBodyClient, modelId);
      const prefixF = `f:${modelId}:`;
      const prefixL = `l:${modelId}:`;
      for (const k of Array.from(this._destroyedSpatialKeys)) {
        if (k.startsWith(prefixF) || k.startsWith(prefixL)) {
          this._destroyedSpatialKeys.delete(k);
        }
      }
    }
    this._clearDestructionOwners(modelId);
    this._host.bumpDrawsRevision();
    this._host.markGltfStyleMutated();
  }

  private _clearDestructionOwners(modelId?: number): void {
    for (const [target, owner] of this._destructionOwners) {
      if (modelId !== undefined && target.modelId !== modelId) {
        continue;
      }

      this._destructionOwners.delete(target);

      if (owner.nanite !== undefined) {
        this._host.unified?.releasePreparedDestructionMasks(owner.nanite);
      }
    }

    if (modelId !== undefined) {
      this._host.unified?.clearDestructionMasks(modelId);
      this._host.gltfStyles.clearDestructionMasks(modelId);
      return;
    }

    for (const id of this._host.instances.keys()) {
      this._host.unified?.clearDestructionMasks(id);
      this._host.gltfStyles.clearDestructionMasks(id);
    }
  }

  private _publishDestructionOwner(owner: DestructionMaskOwner, masked: boolean): void {
    if (owner.nanite !== undefined) {
      const runtime = this._host.unified;
      if (runtime === undefined) {
        throw new Error('Unified runtime was retired before destruction commit.');
      }
      runtime.applyPreparedDestructionMasks(owner.nanite, masked);
    } else {
      this._host.gltfStyles.setDestructionMasks(owner.target.modelId, [owner.target], masked);
    }
  }

  /**
   * Multiple logical targets can resolve to the same local feature. Reapply
   * remaining owners after removing one so FIFO cannot expose a live group.
   * This runs only at a mask mutation boundary.
   */
  private _removeDestructionOwner(owner: DestructionMaskOwner): void {
    this._destructionOwners.delete(owner.target);
    this._publishDestructionOwner(owner, false);

    for (const other of this._destructionOwners.values()) {
      if (other.target.modelId === owner.target.modelId) {
        this._publishDestructionOwner(other, true);
      }
    }
  }

  private _enqueueFracture(
    token: DestructionCommitToken,
    desc: FractureMountDescriptor,
    prepared?: PreparedNaniteDestructionMask,
    expectedParentFractureId?: number
  ): Promise<MountedFracture | null> {
    const owner: DestructionMaskOwner | undefined =
      desc.hiddenTarget === undefined ? undefined : { target: desc.hiddenTarget, nanite: prepared };

    const recycled: DestructionMaskOwner[] = [];
    let appliedOwner = false;

    this._host.registerGeometryWork();

    const pending = this._destructionCommit.enqueue<MountedFracture>({
      token,

      mount: () => {
        if (desc.parentPieceGlobalIndex !== undefined) {
          const current = this._host.fractureRuntime.getPieceSecondarySource(desc.parentPieceGlobalIndex);

          // A FIFO recycle can hand the same piece slot to a different group
          // between the GPU pose readback and this synchronous mount.
          if (
            current === undefined ||
            current.fractureId !== expectedParentFractureId ||
            current.modelId !== desc.modelId
          ) {
            throw new Error('Secondary fracture parent was retired.');
          }
        }

        return this._host.fractureRuntime.mountFracture(desc, true);
      },

      applyMask: (mounted) => {
        recycled.length = 0;
        appliedOwner = false;

        for (const target of mounted.recycledHiddenTargets) {
          const previous = this._destructionOwners.get(target);
          if (previous === undefined) {
            continue;
          }

          recycled.push(previous);
          this._removeDestructionOwner(previous);
          this._pendingMaskTouchedOpaque = true;
          if (previous.nanite === undefined) {
            this._pendingMaskTouchedGltf = true;
          }
        }

        if (owner !== undefined) {
          appliedOwner = true;
          this._destructionOwners.set(owner.target, owner);
          this._publishDestructionOwner(owner, true);
          if (!desc.translucent) {
            this._pendingMaskTouchedOpaque = true;
          }
          if (owner.nanite === undefined) {
            this._pendingMaskTouchedGltf = true;
          }
        }
      },

      rollbackMask: () => {
        try {
          if (owner !== undefined && appliedOwner) {
            this._removeDestructionOwner(owner);
            appliedOwner = false;
          }
        } finally {
          for (let i = recycled.length - 1; i >= 0; i--) {
            const previous = recycled[i]!;
            this._destructionOwners.set(previous.target, previous);
            this._publishDestructionOwner(previous, true);
          }
          recycled.length = 0;
        }

        if (!desc.translucent || recycled.length > 0) {
          this._host.bumpDrawsRevision();
        }
        if (owner !== undefined && owner.nanite === undefined) {
          this._host.markGltfStyleMutated();
        }
        this._pendingMaskTouchedOpaque = false;
        this._pendingMaskTouchedGltf = false;
      },

      rollbackMount: (mounted) => {
        this._host.fractureRuntime.rollbackMountedFracture(mounted.rollbackHandle!);
      },

      commitMount: (mounted) => {
        this._host.fractureRuntime.commitMountedFracture(mounted.rollbackHandle!);

        for (const previous of recycled) {
          if (previous.nanite !== undefined) {
            this._host.unified?.releasePreparedDestructionMasks(previous.nanite);
          }
        }
        recycled.length = 0;
      },
    });

    return pending.finally(() => {
      if (
        prepared !== undefined &&
        (owner === undefined || this._destructionOwners.get(owner.target) !== owner)
      ) {
        this._host.unified?.releasePreparedDestructionMasks(prepared);
      }
    });
  }

  /** Programmatically fracture a feature, primitive, or component target without screen picking. */
  async fractureFeature(
    target: NormalizedModelStyleTarget,
    options: NormalizedFeatureFractureOptions
  ): Promise<FeatureFractureResult | null> {
    if (this._host.closed) {
      throw new Error('Model collection is destroyed.');
    }
    const entry = this._host.getModel(target.modelId);
    if (entry.status !== 'ready') {
      return null;
    }
    if (entry.mztt !== undefined) {
      const ctx = this._host.unified?.getFractureTileContext(entry.id);
      if (ctx === undefined) {
        return null;
      }
      if (target.kind === 'component') {
        const comp = ctx.components[target.component];
        if (comp === undefined) {
          return null;
        }
        return await this.fractureFromPick(
          {
            kind: 'mztt',
            modelId: entry.id,
            component: target.component,
            geometry: comp.geometry,
          },
          undefined,
          options
        );
      }
      if (target.kind === 'feature' || target.kind === 'primitive') {
        if (ctx.featureDescriptor === undefined) {
          return null;
        }
        const query =
          target.kind === 'feature'
            ? { kind: 'feature' as const, featureId: target.featureId }
            : {
                kind: 'primitive' as const,
                sourcePrimitive: target.sourcePrimitive,
                ...(target.sourceMesh === undefined ? {} : { sourceMesh: target.sourceMesh }),
              };
        const queryKey =
          target.kind === 'feature'
            ? `resolve-feature:${target.featureId}`
            : `resolve-primitive:${target.sourceMesh ?? '*'}:${target.sourcePrimitive}`;

        const queryToken = this._destructionCommit.beginToken(entry.id, queryKey);
        if (queryToken === undefined) {
          return null;
        }

        const operation = this._host.resources.requestNativeStream({
          action: 'resolveFeatureTargets',
          ...ctx.featureDescriptor,
          queries: [query],
        });

        const res = await operation.promise.catch((error: unknown) => {
          const valid = this._destructionCommit.isTokenValid(queryToken);
          this._destructionCommit.releaseToken(queryToken);
          if (!valid) {
            return undefined;
          }
          throw error;
        });

        const valid = this._destructionCommit.isTokenValid(queryToken);
        this._destructionCommit.releaseToken(queryToken);

        if (!valid || res === undefined || res.kind !== 'featureTargets') {
          return null;
        }
        const match = res.results[0]?.matches[0];
        if (match === undefined) {
          return null;
        }
        const indexed =
          target.kind === 'feature'
            ? this._spatialIndex.findFeatureById(entry.id, target.featureId)
            : undefined;
        const geom =
          indexed?.geometry ??
          match.constantGeometries[0] ??
          match.pagedGeometries[0] ??
          ctx.components[0]?.geometry ??
          0;
        const compIdx =
          indexed?.component ??
          Math.max(
            0,
            ctx.components.findIndex((c) => c.geometry === geom)
          );
        return await this.fractureFromPick(
          {
            kind: 'mztt',
            modelId: entry.id,
            component: compIdx,
            geometry: geom,
            ...(target.kind === 'feature' ? { featureId: target.featureId } : {}),
            ...(target.kind === 'primitive'
              ? {
                  sourcePrimitive: target.sourcePrimitive,
                  ...(target.sourceMesh === undefined ? {} : { sourceMesh: target.sourceMesh }),
                }
              : {}),
          },
          undefined,
          options,
          { set: match.set, localId: match.localId }
        );
      }
      return null;
    }

    // Static glTF target.
    const hit: ScenePickResult = {
      kind: 'gltf',
      modelId: entry.id,
      ...(target.kind === 'feature' ? { featureId: target.featureId } : {}),
      ...(target.kind === 'primitive'
        ? {
            sourcePrimitive: target.sourcePrimitive,
            ...(target.sourceMesh === undefined ? {} : { sourceMesh: target.sourceMesh }),
          }
        : {}),
    };
    return await this.fractureFromPick(hit, undefined, options);
  }

  /**
   * Real-time fracture driven by a ScenePickResult + optional camera pick ray.
   * Supports Unified MZTT Nanite features, static glTF primitives/features, and secondary shard fracture.
   */
  async fractureFromPick(
    hit: ScenePickResult,
    ray: { readonly origin: Cartesian3; readonly direction: Cartesian3 } | undefined,
    options: NormalizedFeatureFractureOptions,
    resolvedMzft?: { readonly set: number; readonly localId: number }
  ): Promise<FeatureFractureResult | null> {
    if (this._host.closed) {
      throw new Error('Model collection is destroyed.');
    }
    if (hit.kind === 'fracture') {
      return await fractureSecondaryShard(this._executorCtx, hit, ray, options);
    }
    if (hit.kind === 'mztt') {
      return await fractureMzttTarget(this._executorCtx, hit, ray, options, resolvedMzft);
    }
    return await fractureGltfTarget(this._executorCtx, hit, ray, options);
  }
}
