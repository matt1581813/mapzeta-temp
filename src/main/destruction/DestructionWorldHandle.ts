import type { SceneWorkerClient } from '../bridge/SceneWorkerClient.js';
import type { ModelCollectionHandle } from '../ModelCollectionHandle.js';
import {
  readBatchFractureVolumeOptions,
  readDestructionVolumeQuery,
  type BatchFractureVolumeOptions,
  type BatchFractureVolumeResult,
  type DestructionVolumeQueryOptions,
  type SpatialFeatureCandidate,
} from '../../shared/destruction/DestructionVolumeProtocol.js';
import {
  readMassDestructionOptions,
  type MassDestructionOptions,
} from '../../shared/destruction/MassDestructionProtocol.js';
import {
  readImpactFractureConfig,
  readPhysicsFieldDesc,
  type ImpactFractureOptions,
  type PhysicsFieldOptions,
} from '../../shared/fields/FieldTypes.js';
import type {
  FeatureFractureRuntimeSnapshot,
  FracturePhysicsBackendMode,
} from '../../shared/protocol/FeatureFractureProtocol.js';
import { runArtilleryStrikePreset, type ArtilleryStrikeOptions } from './presets/ArtilleryStrikePreset.js';
import { createTornadoStripPreset, type TornadoStripOptions } from './presets/TornadoStripPreset.js';
import {
  runStructuralCollapsePreset,
  type StructuralCollapseOptions,
} from './presets/StructuralCollapsePreset.js';
import {
  startMassDestructionPreset,
  type InternalMassDestructionSession,
  type MassDestructionSession,
  type MassDestructionSessionSnapshot,
} from './presets/MassDestructionPreset.js';
import { MaterialPhysicsRegistryHandle } from '../physics/MaterialPhysicsRegistryHandle.js';

const EARTH_GRAVITY = 9.81;

export interface ActiveDestructionPreset {
  readonly id: string;
  readonly active: boolean;
  stop(): Promise<void>;
}

/**
 * Main-thread Chaos-style destruction orchestrator bound to `viewer.scene.destruction`.
 * Provides spatial volume queries, batch fracture + structural support collapse, live physics fields,
 * GPU Feature-level full-building mass destruction, and lifecycle-managed scenario presets.
 */
export class DestructionWorldHandle {
  /** Shared scene physical material registry alias (same instance as `viewer.scene.materialPhysics`). */
  readonly materials: MaterialPhysicsRegistryHandle;
  private readonly _activePresets = new Set<ActiveDestructionPreset>();
  private _massSession: MassDestructionSession | undefined;
  private _massSessionInternal: InternalMassDestructionSession | undefined;

  constructor(
    private readonly _bridge: SceneWorkerClient,
    private readonly _models?: ModelCollectionHandle,
    materialPhysics?: MaterialPhysicsRegistryHandle
  ) {
    this.materials = materialPhysics ?? new MaterialPhysicsRegistryHandle(_bridge);
    _models?.setKnownDestructionMaterials(this.materials);
    this.materials.setSyncHook(async () => {
      if (this._massSessionInternal !== undefined) {
        await this._massSessionInternal.syncMaterialFromRegistry().catch(() => undefined);
      }
    });
  }

  /** Query intact architectural features inside a 3D sphere, cylinder, or horizontal slab volume. */
  async queryVolume(query: DestructionVolumeQueryOptions): Promise<readonly SpatialFeatureCandidate[]> {
    this._bridge.requireLive();
    const normalized = readDestructionVolumeQuery(query);
    return await this._bridge.queryFeaturesInVolume(normalized);
  }

  /** Batch-fracture architectural features inside a 3D volume with optional blast field and support collapse. */
  async fractureVolume(options: BatchFractureVolumeOptions): Promise<BatchFractureVolumeResult> {
    this._bridge.requireLive();
    const normalized = readBatchFractureVolumeOptions(options, { knownMaterials: this.materials });
    return await this._bridge.fractureInVolume(normalized);
  }

  /** Upsert a live physics field inside the Resource Worker Rapier3D WASM world. */
  async setField(options: PhysicsFieldOptions): Promise<void> {
    this._bridge.requireLive();
    const field = readPhysicsFieldDesc(options);
    await this._bridge.request({ type: 'setPhysicsField', field });
  }

  /** Remove one active physics field by id. */
  async removeField(fieldId: number): Promise<void> {
    this._bridge.requireLive();
    if (!Number.isSafeInteger(fieldId) || fieldId < 1) {
      throw new RangeError('fieldId must be a positive safe integer.');
    }
    await this._bridge.request({ type: 'removePhysicsField', fieldId });
  }

  /** Remove all active physics fields. */
  async clearFields(): Promise<void> {
    this._bridge.requireLive();
    await this._bridge.request({ type: 'clearPhysicsFields' });
  }

  /** Configure impact-driven automatic secondary fracturing thresholds and concurrency budgets. */
  async setImpactFracture(options?: ImpactFractureOptions): Promise<void> {
    this._bridge.requireLive();
    const config = readImpactFractureConfig(options);
    await this._bridge.request({ type: 'setImpactFractureConfig', config });
  }

  /** Set world downward gravity magnitude in m/s² for rigid-body destruction (engine default 9.81). */
  async setGravity(gravity: number): Promise<void> {
    this._bridge.requireLive();
    if (typeof gravity !== 'number' || !Number.isFinite(gravity) || gravity < 0 || gravity > 100) {
      throw new RangeError('gravity must be a finite number in [0, 100] m/s².');
    }
    await this._bridge.request({ type: 'setPhysicsGravity', gravity });
    if (this._massSession !== undefined) {
      const clampedScale = Math.min(6, Math.max(0, gravity / EARTH_GRAVITY));
      await this._massSession.update({ gravityScale: clampedScale }).catch(() => undefined);
    }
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

  /** Inspect live fracture pool counts, WASM rigid-body collisions, auto-fractures, and active fields. */
  async inspect(): Promise<FeatureFractureRuntimeSnapshot> {
    this._bridge.requireLive();
    return await this._bridge.inspectModelFractures();
  }

  /** Run the artillery strike preset (crater fracture + radial shockwave + optional support collapse). */
  async triggerArtilleryStrike(options?: ArtilleryStrikeOptions): Promise<BatchFractureVolumeResult> {
    this._bridge.requireLive();
    return await runArtilleryStrikePreset(this, options);
  }

  /** Start the continuous tornado facade-stripping preset and register it for lifecycle cleanup. */
  startTornadoStrip(options?: TornadoStripOptions): ActiveDestructionPreset {
    this._bridge.requireLive();
    const raw = createTornadoStripPreset(this, options);
    const wrapped: ActiveDestructionPreset = {
      id: raw.id,
      get active(): boolean {
        return raw.active;
      },
      stop: async () => {
        this._activePresets.delete(wrapped);
        await raw.stop();
      },
    };
    this._activePresets.add(wrapped);
    return wrapped;
  }

  /**
   * Launch a full-building mass destruction session (`'feature'`, `'hybrid'`, or `'primitive'`).
   * In `'feature'` and `'hybrid'` modes, compiles a stateful GPU `FeatureTransformProgram` that detaches
   * up to 100% of all matching curtain-wall features at full frame rate with zero CPU mesh slicing.
   */
  async startMassDestruction(options?: MassDestructionOptions): Promise<MassDestructionSession> {
    this._bridge.requireLive();
    const normalized = readMassDestructionOptions(options);
    if (
      (normalized.granularity === 'feature' || normalized.granularity === 'hybrid') &&
      this._models === undefined
    ) {
      throw new Error(
        'Mass destruction GPU feature granularity requires a ModelCollectionHandle bound to SceneHandle.'
      );
    }
    if (this._massSession !== undefined) {
      const previous = this._massSession;
      this._massSession = undefined;
      this._massSessionInternal = undefined;
      this._activePresets.delete(previous);
      await previous.destroyProgram().catch(() => undefined);
    }
    const raw = await startMassDestructionPreset(this, this._models!, normalized, {
      gpuShardsPerPanel: options?.shatter?.gpuShardsPerPanel !== undefined,
      shatterBurstScale: options?.shatter?.shatterBurstScale !== undefined,
      keepIntactPanelRatio: options?.shatter?.keepIntactPanelRatio !== undefined,
    });
    const wrapped: MassDestructionSession = {
      id: raw.id,
      effect: raw.effect,
      granularity: raw.granularity,
      get active(): boolean {
        return raw.active;
      },
      get windEnabled(): boolean {
        return raw.windEnabled;
      },
      update: (patch) => raw.update(patch),
      stopWind: () => raw.stopWind(),
      inspectProgram: () => raw.inspectProgram(),
      stop: async () => {
        this._activePresets.delete(wrapped);
        await raw.stop();
      },
      destroyProgram: async () => {
        this._activePresets.delete(wrapped);
        if (this._massSession === wrapped) {
          this._massSession = undefined;
          this._massSessionInternal = undefined;
        }
        await raw.destroyProgram();
      },
    };
    this._massSession = wrapped;
    this._massSessionInternal = raw;
    this._activePresets.add(wrapped);
    return wrapped;
  }

  /** Inspect the active full-building GPU mass destruction session, if any. */
  async inspectMassDestruction(): Promise<MassDestructionSessionSnapshot | null> {
    this._bridge.requireLive();
    if (this._massSession === undefined) {
      return null;
    }
    return await this._massSession.inspectProgram();
  }

  /** Run the controlled base demolition & cascading structural support collapse preset. */
  async triggerStructuralCollapse(options?: StructuralCollapseOptions): Promise<BatchFractureVolumeResult> {
    this._bridge.requireLive();
    return await runStructuralCollapsePreset(this, options);
  }

  /** Stop every active continuous preset (e.g. tornado sweeps). */
  async stopAllPresets(): Promise<void> {
    const running = Array.from(this._activePresets);
    this._activePresets.clear();
    await Promise.all(running.map((p) => p.stop().catch(() => undefined)));
  }

  /** Stop all presets, clear all physics fields, clear all shards, destroy GPU mass programs, and restore every damaged facade. */
  async clearAll(modelId?: number): Promise<void> {
    this._bridge.requireLive();
    if (modelId === undefined) {
      await this.stopAllPresets();
      if (this._massSession !== undefined) {
        const activeMass = this._massSession;
        this._massSession = undefined;
        this._massSessionInternal = undefined;
        await activeMass.destroyProgram().catch(() => undefined);
      }
      await this.clearFields();
    }
    await this._bridge.request({
      type: 'clearModelFractures',
      ...(modelId === undefined ? {} : { modelId }),
    });
    if (modelId === undefined) {
      this.materials.reclaimRetiredSlots();
    }
  }

  /** @internal Stop local main-thread preset timers when Viewer tears down. */
  destroy(): void {
    this.materials.destroy();
    const running = Array.from(this._activePresets);
    this._activePresets.clear();
    for (const preset of running) {
      void preset.stop().catch(() => undefined);
    }
    if (this._massSession !== undefined) {
      const activeMass = this._massSession;
      this._massSession = undefined;
      this._massSessionInternal = undefined;
      void activeMass.destroyProgram().catch(() => undefined);
    }
  }
}
