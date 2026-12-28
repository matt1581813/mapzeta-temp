import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type {
  FeatureTransformProgramPatch,
  FeatureTransformProgramRuntimeSnapshot,
  NormalizedFeatureBoundsPolicy,
  NormalizedFeatureTransformProgramOptions,
} from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureStyleEntry,
  NormalizedModelStyleTarget,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NaniteCullPipeline, NaniteExplodeCullParams } from './NaniteCullPipeline.js';
import { createExplodeCullScratch, populateExplodeCullParams } from './NaniteExplodeBounds.js';
import type { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import { NaniteInstanceExplodePass } from './NaniteInstanceExplodePass.js';
import type { NanitePagePool } from './NanitePagePool.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import type {
  NaniteStyleController,
  PreparedNaniteDestructionMask,
  StyleMutationOutcome,
} from './NaniteStyleController.js';

export interface NaniteDynamicControlHost {
  readonly backend: WebGPUBackend;
  readonly cull: NaniteCullPipeline;
  readonly pool: NanitePagePool;
  readonly scene: NaniteSceneTable;
  readonly stylePool: NaniteFeatureStylePool;
  readonly styles: NaniteStyleController;
  readonly isClosed: () => boolean;
  readonly onOcclusionDirty: () => void;
  readonly onOutlineDirty: () => void;
  readonly onReselectOnly: () => void;
  readonly onGlobalTransformActiveChanged?: (active: boolean, modelIds?: readonly number[]) => void;
}

/**
 * Coordinates per-feature styles, destruction masks, GPU explode bounds, custom
 * FeatureTransformPrograms, and shatter spawn binding for NaniteUnifiedRuntime.
 */
export class NaniteDynamicControlCoordinator {
  private _transformPass: NaniteFeatureTransformPass | undefined;
  private _transformPassPromise: Promise<NaniteFeatureTransformPass> | undefined;
  private _instanceExplodePass: NaniteInstanceExplodePass | undefined;
  private _instanceExplodePassPromise: Promise<NaniteInstanceExplodePass> | undefined;
  private _shatterSpawnBuffer: GPUBuffer | undefined;
  private _explodeOptions: NormalizedModelExplodeOptions | undefined;
  private _explodeOriginEcef: readonly [number, number, number] = [0, 0, 0];
  private _explodeUpEcef: readonly [number, number, number] = [0, 0, 1];
  private _explodeLayerScale = 180;
  private _dynamicTransformMotion = false;
  private _pendingDynamicMutation = false;
  private readonly _explodeCullScratch = createExplodeCullScratch();
  private _customProgramActive = false;
  private _customProgramPolicy: NormalizedFeatureBoundsPolicy | undefined;
  private _customProgramModelIds: readonly number[] | undefined;
  private _spatialTransformRevision = 0;

  constructor(private readonly _host: NaniteDynamicControlHost) {}

  get spatialTransformRevision(): number {
    return this._spatialTransformRevision;
  }

  get hasDynamicTransformMotion(): boolean {
    return this._dynamicTransformMotion;
  }

  get transformPass(): NaniteFeatureTransformPass | undefined {
    return this._transformPass;
  }

  get isExplodeOrCustomProgramActive(): boolean {
    return this._explodeOptions?.enabled === true || this._customProgramActive;
  }

  async ensureTransformPass(): Promise<NaniteFeatureTransformPass> {
    if (this._transformPass !== undefined) {
      await this._host.cull.ensureDynamicPipelines();
      return this._transformPass;
    }
    this._transformPassPromise ??= Promise.all([
      NaniteFeatureTransformPass.create(this._host.backend),
      this._host.cull.ensureDynamicPipelines(),
    ]).then(([pass]) => {
      if (this._host.isClosed()) {
        pass.destroy();
        throw new Error('NaniteUnifiedRuntime is closed.');
      }
      this._transformPass = pass;
      if (this._shatterSpawnBuffer !== undefined) {
        pass.setShatterSpawnBuffer(this._shatterSpawnBuffer);
      }
      return pass;
    });
    return this._transformPassPromise;
  }

  prepareDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[]
  ): Promise<PreparedNaniteDestructionMask | undefined> {
    if (this._host.isClosed()) {
      return Promise.resolve(undefined);
    }
    return this._host.styles.prepareDestructionMasks(modelId, targets);
  }

  applyPreparedDestructionMasks(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    const outcome = this._host.styles.applyPreparedDestructionMasks(prepared, masked);
    this.applyDestructionMaskOutcome(outcome);
    return outcome;
  }

  async setDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[],
    masked: boolean
  ): Promise<StyleMutationOutcome> {
    const outcome = await this._host.styles.setDestructionMasks(modelId, targets, masked);
    this.applyStyleMutationOutcome(outcome);
    return outcome;
  }

  clearDestructionMasks(modelId: number): StyleMutationOutcome {
    const outcome = this._host.styles.clearDestructionMasks(modelId);
    this.applyStyleMutationOutcome(outcome);
    return outcome;
  }

  releasePreparedDestructionMasks(prepared: PreparedNaniteDestructionMask): void {
    this._host.styles.releasePreparedDestructionMasks(prepared);
  }

  hasStyledModel(modelId: number): boolean {
    return this._host.styles.hasModel(modelId);
  }

  async applyModelFeatureStyles(
    modelId: number,
    entries: readonly NormalizedModelFeatureStyleEntry[]
  ): Promise<boolean> {
    if (this._host.isClosed() || !this._host.styles.hasModel(modelId)) {
      return false;
    }
    const outcome = await this._host.styles.applyEntries(modelId, entries);
    if (outcome.occlusionDirty || outcome.styleDirty) {
      this._spatialTransformRevision++;
    }
    this.applyStyleMutationOutcome(outcome);
    return true;
  }

  async clearModelFeatureStyles(
    modelId: number,
    targets?: readonly NormalizedModelStyleTarget[]
  ): Promise<boolean> {
    if (this._host.isClosed() || !this._host.styles.hasModel(modelId)) {
      return false;
    }
    const outcome = await this._host.styles.clearModel(modelId, targets);
    if (outcome.occlusionDirty || outcome.styleDirty) {
      this._spatialTransformRevision++;
    }
    this.applyStyleMutationOutcome(outcome);
    return true;
  }

  async setExplodeEffect(
    options: NormalizedModelExplodeOptions | undefined,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): Promise<void> {
    if (this._host.isClosed()) {
      return;
    }
    if (options?.enabled === true) {
      await this._host.cull.ensureDynamicPipelines();
      if (this._host.isClosed()) {
        return;
      }
    }
    this._explodeOptions = options;
    this._explodeOriginEcef = originEcef;
    this._explodeUpEcef = upEcef;
    this._explodeLayerScale = Math.max(0.5, layerScale);
    this._spatialTransformRevision++;
    const explodeActive = options?.enabled === true && options.progress > 0;
    if (explodeActive) {
      this._host.onGlobalTransformActiveChanged?.(true, options?.modelIds);
    }
    let outcome = await this._host.styles.setExplodeEffect(options);
    if (this._host.isClosed()) {
      return;
    }
    if (this._host.styles.hasInstanceExplodeTiles(options)) {
      const instPass = await this.ensureInstanceExplodePass();
      if (this._host.isClosed()) {
        return;
      }
      if (this._host.styles.syncInstanceExplodePass(instPass, options) || instPass.activeTileCount > 0) {
        outcome = {
          occlusionDirty: true,
          outlineDirty: outcome.outlineDirty,
          styleDirty: true,
        };
      }
    } else if (this._instanceExplodePass !== undefined) {
      if (this._host.styles.syncInstanceExplodePass(this._instanceExplodePass, options)) {
        outcome = {
          occlusionDirty: true,
          outlineDirty: outcome.outlineDirty,
          styleDirty: true,
        };
      }
    }
    if (!explodeActive) {
      this._host.onGlobalTransformActiveChanged?.(
        this._customProgramActive,
        this._customProgramActive ? this._customProgramModelIds : undefined
      );
    }
    this.applyStyleMutationOutcome(outcome);
  }

  async ensureInstanceExplodePass(): Promise<NaniteInstanceExplodePass> {
    if (this._instanceExplodePass !== undefined) {
      return this._instanceExplodePass;
    }
    this._instanceExplodePassPromise ??= NaniteInstanceExplodePass.create(this._host.backend).then(
      (pass) => {
        if (this._host.isClosed()) {
          pass.destroy();
          throw new Error('NaniteUnifiedRuntime is closed.');
        }
        this._instanceExplodePass = pass;
        this._host.styles.setInstanceExplodePass(pass);
        return pass;
      }
    );
    return this._instanceExplodePassPromise;
  }

  encodeInstanceExplodePass(encoder: GPUCommandEncoder): boolean {
    if (this._instanceExplodePass === undefined || this._instanceExplodePass.activeTileCount === 0) {
      return false;
    }
    const dispatched = this._instanceExplodePass.encode(
      encoder,
      this._host.scene,
      this._explodeOptions,
      this._explodeOriginEcef,
      this._explodeUpEcef,
      this._explodeLayerScale
    );
    if (dispatched) {
      this._pendingDynamicMutation = true;
      this._spatialTransformRevision++;
    }
    return dispatched;
  }

  async setFeatureTransformProgram(
    options: NormalizedFeatureTransformProgramOptions,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): Promise<void> {
    if (this._host.isClosed()) {
      return;
    }
    const pass = await this.ensureTransformPass();
    await pass.setCustomProgram(options);
    if (this._host.isClosed()) {
      return;
    }
    this._customProgramActive = options.enabled;
    this._customProgramPolicy = options.boundsPolicy;
    this._customProgramModelIds = options.modelIds;
    this._explodeOriginEcef = originEcef;
    this._explodeUpEcef = upEcef;
    this._explodeLayerScale = Math.max(0.5, layerScale);
    this._spatialTransformRevision++;
    this._pendingDynamicMutation = true;
    const explodeActive = this._explodeOptions?.enabled === true && this._explodeOptions.progress > 0;
    this._host.onGlobalTransformActiveChanged?.(
      options.enabled || explodeActive,
      options.enabled ? options.modelIds : explodeActive ? this._explodeOptions?.modelIds : undefined
    );
    this._host.onReselectOnly();
    const outcome = await this._host.styles.setCustomProgramState({
      enabled: options.enabled,
      modelIds: options.modelIds,
      boundsPolicy: options.boundsPolicy,
    });
    this.applyStyleMutationOutcome(outcome);
  }

  async updateFeatureTransformProgram(patch: FeatureTransformProgramPatch): Promise<void> {
    if (this._host.isClosed() || this._transformPass === undefined) {
      return;
    }
    const changed = this._transformPass.updateCustomProgram(patch);
    if (!changed) {
      return;
    }
    const prevActive = this._customProgramActive;
    const prevPolicy = this._customProgramPolicy;
    if (patch.enabled !== undefined) {
      this._customProgramActive = patch.enabled;
    }
    if (patch.boundsPolicy !== undefined) {
      this._customProgramPolicy = patch.boundsPolicy;
    }
    this._spatialTransformRevision++;
    this._pendingDynamicMutation = true;
    this._host.onReselectOnly();
    if (prevActive !== this._customProgramActive || prevPolicy !== this._customProgramPolicy) {
      const explodeActive = this._explodeOptions?.enabled === true && this._explodeOptions.progress > 0;
      this._host.onGlobalTransformActiveChanged?.(
        this._customProgramActive || explodeActive,
        this._customProgramActive
          ? this._customProgramModelIds
          : explodeActive
            ? this._explodeOptions?.modelIds
            : undefined
      );
      const outcome = await this._host.styles.setCustomProgramState(
        this._customProgramPolicy === undefined
          ? undefined
          : {
              enabled: this._customProgramActive,
              modelIds: this._customProgramModelIds,
              boundsPolicy: this._customProgramPolicy,
            }
      );
      this.applyStyleMutationOutcome(outcome);
    }
  }

  async clearFeatureTransformProgram(): Promise<void> {
    if (this._host.isClosed()) {
      return;
    }
    const cleared = this._transformPass?.clearCustomProgram() ?? false;
    const wasActive = this._customProgramActive || this._customProgramPolicy !== undefined;
    this._customProgramActive = false;
    this._customProgramPolicy = undefined;
    this._customProgramModelIds = undefined;
    if (!cleared && !wasActive) {
      return;
    }
    this._spatialTransformRevision++;
    this._pendingDynamicMutation = true;
    const explodeActive = this._explodeOptions?.enabled === true && this._explodeOptions.progress > 0;
    this._host.onGlobalTransformActiveChanged?.(
      explodeActive,
      explodeActive ? this._explodeOptions?.modelIds : undefined
    );
    this._host.onReselectOnly();
    const outcome = await this._host.styles.setCustomProgramState(undefined);
    this.applyStyleMutationOutcome(outcome);
  }

  inspectFeatureTransformProgram(programId: number): FeatureTransformProgramRuntimeSnapshot | null {
    if (this._host.isClosed() || this._transformPass === undefined) {
      return null;
    }
    return this._transformPass.inspectCustomProgram(programId);
  }

  setShatterSpawnBuffer(buffer: GPUBuffer | undefined): void {
    this._shatterSpawnBuffer = buffer;
    this._transformPass?.setShatterSpawnBuffer(buffer);
  }

  getStatefulSimulationFrame(): ReturnType<NaniteFeatureTransformPass['getStatefulSimulationFrame']> {
    if (this._host.isClosed() || this._transformPass === undefined) {
      return undefined;
    }
    return this._transformPass.getStatefulSimulationFrame();
  }

  updateExplodeFrame(
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): void {
    const safeScale = Math.max(0.5, layerScale);
    if (
      originEcef[0] !== this._explodeOriginEcef[0] ||
      originEcef[1] !== this._explodeOriginEcef[1] ||
      originEcef[2] !== this._explodeOriginEcef[2] ||
      upEcef[0] !== this._explodeUpEcef[0] ||
      upEcef[1] !== this._explodeUpEcef[1] ||
      upEcef[2] !== this._explodeUpEcef[2] ||
      safeScale !== this._explodeLayerScale
    ) {
      this._explodeOriginEcef = originEcef;
      this._explodeUpEcef = upEcef;
      this._explodeLayerScale = safeScale;
      this._spatialTransformRevision++;
    }
  }

  encodeTransformPass(encoder: GPUCommandEncoder, nowMs: number): boolean {
    this._dynamicTransformMotion = this._pendingDynamicMutation;
    this._pendingDynamicMutation = false;
    if (this._transformPass !== undefined && this._transformPass.activeTileCount > 0) {
      const transformsChanged = this._transformPass.encode(
        encoder,
        this._host.stylePool,
        this._host.pool,
        this._explodeOptions,
        this._explodeOriginEcef,
        this._explodeUpEcef,
        this._explodeLayerScale,
        this._host.scene,
        nowMs
      );
      if (transformsChanged) {
        this._dynamicTransformMotion = true;
        this._spatialTransformRevision++;
        return true;
      }
    }
    return false;
  }

  getExplodeCullParams(
    hasHzbHistory: boolean,
    hzbTransformRevision: number,
    hzbResidencyRevision: number,
    hzbActiveInstanceRevision: number
  ): NaniteExplodeCullParams {
    const dynPrevSame =
      !this._dynamicTransformMotion &&
      hasHzbHistory &&
      hzbTransformRevision === this._spatialTransformRevision &&
      hzbResidencyRevision === this._host.scene.residencyRevision &&
      hzbActiveInstanceRevision === this._host.scene.activeInstanceRevision;
    return populateExplodeCullParams(
      this._explodeCullScratch,
      this._explodeOptions,
      this._explodeOriginEcef,
      this._explodeUpEcef,
      this._explodeLayerScale,
      this._host.styles.maxManualBoundExpandMeters,
      dynPrevSame,
      this._customProgramActive,
      this._customProgramPolicy
    );
  }

  applyDestructionMaskOutcome(outcome: StyleMutationOutcome): void {
    if (outcome.occlusionDirty) {
      this._host.onOcclusionDirty();
    } else if (outcome.outlineDirty) {
      this._host.onOutlineDirty();
    } else if (outcome.reselectOnly) {
      this._host.onReselectOnly();
    }
  }

  applyStyleMutationOutcome(outcome: StyleMutationOutcome): void {
    if (outcome.occlusionDirty) {
      this._pendingDynamicMutation = true;
      this._host.onOcclusionDirty();
    } else if (outcome.outlineDirty || (outcome.styleDirty && !outcome.glassOnlyDestruction)) {
      this._pendingDynamicMutation = true;
      if (outcome.outlineDirty) {
        this._host.onOutlineDirty();
      }
    } else if (outcome.reselectOnly) {
      this._host.onReselectOnly();
    }
  }

  settle(submitted: boolean): void {
    this._transformPass?.settle(submitted);
  }

  async destroy(): Promise<void> {
    if (this._transformPassPromise !== undefined) {
      await this._transformPassPromise.catch(() => undefined);
    }
    if (this._instanceExplodePassPromise !== undefined) {
      await this._instanceExplodePassPromise.catch(() => undefined);
    }
    this._host.styles.setInstanceExplodePass(undefined);
    this._instanceExplodePass?.destroy();
    this._instanceExplodePass = undefined;
    this._transformPass?.destroy();
    this._transformPass = undefined;
  }
}
