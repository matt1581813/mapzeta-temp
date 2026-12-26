import { Cartesian3, Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { NaniteSurfacePhase } from '../../../pipeline/contracts/SceneGeometryWork.js';
import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { Camera } from '../../../scene/Camera.js';
import type { FeatureDescriptor } from '../../../../shared/nanite/NativeStream.js';
import type {
  FeatureTransformProgramPatch,
  FeatureTransformProgramRuntimeSnapshot,
  NormalizedFeatureTransformProgramOptions,
} from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureStyleEntry,
  NormalizedModelStyleTarget,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NaniteDrawSample } from '../../../../shared/protocol/SceneProtocol.js';
import type {
  NaniteGeometryDebugOptions,
  NaniteGeometryStreamDiagnostics,
  NaniteGeometryVisMode,
  NanitePbrTextureDiagnostics,
  NaniteSvtControlOptions,
} from '../../../../shared/nanite/NanitePbrMaterial.js';
import { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { OutlineGroupRegistry } from '../../model/OutlineGroupRegistry.js';
import type { PickDraws } from '../../picking/PickPass.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import { NaniteCullPipeline, type NaniteCullViewInput } from './NaniteCullPipeline.js';
import { NaniteDynamicControlCoordinator } from './NaniteDynamicControlCoordinator.js';
import { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import type { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import { NaniteFeedback, type NaniteFeedbackCallbacks } from './NaniteFeedback.js';
import { NaniteHzbPyramid } from './NaniteHzbPyramid.js';
import {
  NANITE_BINS_PER_BANK,
  NANITE_DEFAULT_MAX_BYTES,
  nativeModelBufferManagerOptions,
} from './NaniteLimits.js';
import {
  mountNaniteMznModel,
  mountNanitePbrModel,
  type InternalMountedPbrModel,
  type MountedMznModelContext,
  type MountedNanitePbrModel,
  type NaniteComponentMetadata,
  type NaniteModelMountHost,
  type NaniteTrianglePick,
  type ResolveNanitePick,
  type UnifiedMountMznModelOptions,
  type UnifiedMountPbrModelOptions,
} from './NaniteModelMounter.js';
import { NanitePagePool } from './NanitePagePool.js';
import { NanitePickAndStatsTracker } from './NanitePickAndStatsTracker.js';
import { NaniteRasterPass } from './NaniteRasterPass.js';
import { NaniteSceneTable, type NaniteSceneFlushTransaction } from './NaniteSceneTable.js';
import {
  NaniteStyleController,
  type PreparedNaniteDestructionMask,
  type StyleMutationOutcome,
} from './NaniteStyleController.js';
import { NaniteVisibilityPass } from './NaniteVisibilityPass.js';
import { NaniteTextureBank } from './textures/NaniteTextureBank.js';
import { MznPageStreamer } from './streaming/MznPageStreamer.js';

export type {
  MountedNanitePbrModel,
  NaniteComponentMetadata,
  NaniteTrianglePick,
  ResolveNanitePick,
  UnifiedMountMznModelOptions,
  UnifiedMountPbrModelOptions,
};

const OPENING_PIXELS = 1;

/**
 * Scene-wide unified Nanite GPU runtime coordinating pooled 16 KiB compact cluster chunks,
 * flat SceneTable state, single-pass GPU LOD, 3-phase HZB occlusion, OIT glass, and picking.
 */
export class NaniteUnifiedRuntime {
  clusterOcclusionRevision = 0;
  interactiveClusterView = false;

  private readonly _pbrModels = new Set<InternalMountedPbrModel>();
  private readonly _mznModels = new Map<number, MountedMznModelContext>();
  private readonly _pickAndStats: NanitePickAndStatsTracker;
  private readonly _styles: NaniteStyleController;
  private readonly _dynamicControl: NaniteDynamicControlCoordinator;
  private readonly _mznStreamer: MznPageStreamer;
  private readonly _mountHost: NaniteModelMountHost;

  private _colorScale = 1;
  private _visibleGlassCount = 0;
  private _forceReselect = true;
  private _cutRebuiltThisFrame = false;
  private _pendingHistoryCommit = true;
  private _frameCommitHistory = false;
  private _hadSubmittedFrame = false;
  private _surfaceUniformWritten = false;
  private _hadGlassLastClassify = false;
  private _flushTx: NaniteSceneFlushTransaction | undefined;
  private _latestCullInput: NaniteCullViewInput | undefined;
  private readonly _cullInputPlanesScratch: { x: number; y: number; z: number; w: number }[] = Array.from(
    { length: 6 },
    () => ({ x: 0, y: 0, z: 0, w: 0 })
  );
  private readonly _cullInputCamPosScratch = { x: 0, y: 0, z: 0 };
  private readonly _cullInputCamFwdScratch = { x: 0, y: 0, z: -1 };
  private readonly _cullInputScratch: {
    cameraPositionWC: { x: number; y: number; z: number };
    forwardWC: { x: number; y: number; z: number };
    planes: { x: number; y: number; z: number; w: number }[];
    near: number;
    projectionY: number;
    physicalHeight: number;
    maximumPixelsPerEdge: number;
    hysteresis: number;
    orthographic: boolean;
    includeResidentDemand: boolean;
    commitHistory: boolean;
    currentRelativeViewProjection?: Matrix4;
    currentCameraWC?: Cartesian3;
  } = {
    cameraPositionWC: this._cullInputCamPosScratch,
    forwardWC: this._cullInputCamFwdScratch,
    planes: this._cullInputPlanesScratch,
    near: 0.1,
    projectionY: 1,
    physicalHeight: 1,
    maximumPixelsPerEdge: OPENING_PIXELS,
    hysteresis: 0,
    orthographic: false,
    includeResidentDemand: true,
    commitHistory: true,
  };
  private _lastFineSelectionSpatialRev = -1;

  private _lastBaseViewRev = -1;
  private _lastBaseProjRev = -1;
  private _lastPhysicalHeight = 0;
  private _lastResidencyRev = -1;
  private _lastActiveRev = -1;
  private _lastCapRev = -1;
  private _lastBankRev = -1;
  private _lastStyleRev = -1;
  private _baseView: FrameView | undefined;
  private _rasterView: FrameView | undefined;

  private readonly _planes: { x: number; y: number; z: number; w: number }[] = Array.from(
    { length: 6 },
    () => ({ x: 0, y: 0, z: 0, w: 0 })
  );
  private readonly _camPos = { x: 0, y: 0, z: 0 };
  private readonly _camForward = { x: 0, y: 0, z: -1 };
  private _cullNear = 0.1;
  private _cullProjY = 1;
  private _cullOrtho = false;

  private _hasHzbHistory = false;
  private _hzbBuiltThisFrame = false;
  private readonly _hzbViewProjection = new Matrix4();
  private readonly _hzbViewMatrix = new Matrix4();
  private readonly _hzbEye = new Cartesian3();
  private readonly _pendingHzbViewProjection = new Matrix4();
  private readonly _pendingHzbViewMatrix = new Matrix4();
  private readonly _pendingHzbEye = new Cartesian3();
  private _hzbTransformRevision = -1;
  private _hzbResidencyRevision = -1;
  private _hzbActiveInstanceRevision = -1;

  private _closed = false;

  private readonly _feedbackCallbacks: NaniteFeedbackCallbacks = {
    onSummary: ({ visibleCount, overflowCount }) => {
      if (overflowCount > 0 && !this._closed) {
        this._cull.ensureVisibleCapacity(visibleCount + overflowCount);
        this._forceReselect = true;
        this._feedback.markDirty();
      }
    },
    onPageDemand: (instance, pageIndex, wanted, used, priority) => {
      this._mznStreamer.recordPageDemand(instance.instanceId, pageIndex, wanted, used, priority ?? 0);
    },
    onComplete: (submissionSerial) => {
      if (!this._closed) {
        this._mznStreamer.applyFeedback(submissionSerial);
      }
    },
  };

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _pool: NanitePagePool,
    private readonly _scene: NaniteSceneTable,
    private readonly _stylePool: NaniteFeatureStylePool,
    private readonly _cull: NaniteCullPipeline,
    private readonly _raster: NaniteRasterPass,
    private readonly _vis: NaniteVisibilityPass,
    private readonly _textureBank: NaniteTextureBank,
    private readonly _hzb: NaniteHzbPyramid,
    private readonly _feedback: NaniteFeedback,
    private readonly _viewUniforms: ModelViewUniforms
  ) {
    this._pickAndStats = new NanitePickAndStatsTracker(_backend);
    this._styles = new NaniteStyleController(
      _stylePool,
      _pool,
      _scene,
      _resources,
      () => _backend.frameSubmissionSerial + 1,
      (outcome) => this._dynamicControl.applyStyleMutationOutcome(outcome),
      () => this._dynamicControl.ensureTransformPass()
    );
    this._dynamicControl = new NaniteDynamicControlCoordinator({
      backend: _backend,
      cull: _cull,
      pool: _pool,
      scene: _scene,
      stylePool: _stylePool,
      styles: this._styles,
      isClosed: () => this._closed,
      onOcclusionDirty: () => {
        this._hasHzbHistory = false;
        this._cull.invalidateCommittedHistory();
        this._forceReselect = true;
        this.clusterOcclusionRevision++;
        this._feedback.markDirty();
      },
      onOutlineDirty: () => {
        this._forceReselect = true;
        this.clusterOcclusionRevision++;
      },
      onReselectOnly: () => {
        this._forceReselect = true;
      },
    });
    const markReselectAndFeedback = () => {
      this._forceReselect = true;
      this._feedback.markDirty();
    };
    this._mznStreamer = new MznPageStreamer({
      resources: _resources,
      pool: _pool,
      scene: _scene,
      isClosed: () => this._closed,
      nextSubmissionSerial: () => _backend.frameSubmissionSerial + 1,
      recordPickSlots: (pageIndex, slots) => this._pickAndStats.recordPickSlots(pageIndex, slots),
      clearPickSlots: (slots) => this._pickAndStats.clearPickSlots(slots),
      markReselectAndFeedback,
    });
    this._mountHost = {
      pool: _pool,
      scene: _scene,
      vis: _vis,
      textureBank: _textureBank,
      styles: this._styles,
      resources: _resources,
      mznStreamer: this._mznStreamer,
      pbrModels: this._pbrModels,
      mznModels: this._mznModels,
      instanceMeta: this._pickAndStats.instanceMeta,
      isClosed: () => this._closed,
      recordPickSlots: (pageIndex, slots) => this._pickAndStats.recordPickSlots(pageIndex, slots),
      clearPickSlots: (slots) => this._pickAndStats.clearPickSlots(slots),
      adjustVisibleGlassCount: (delta) => {
        this._visibleGlassCount = Math.max(0, this._visibleGlassCount + delta);
      },
      markReselectAndFeedback,
      getTransformPass: () => this._dynamicControl.transformPass,
      isExplodeOrCustomProgramActive: () => this._dynamicControl.isExplodeOrCustomProgramActive,
      applyStyleMutationOutcome: (outcome) => this._dynamicControl.applyStyleMutationOutcome(outcome),
    };
  }

  static async create(
    backend: WebGPUBackend,
    resources: ResourceClient,
    outlines?: OutlineGroupRegistry,
    options?: {
      readonly onRasterReady?: (prepareGlass: (targetFormat?: GPUTextureFormat) => Promise<void>) => void;
      readonly initialResolveVariant?: 0 | 1 | 2;
    }
  ): Promise<NaniteUnifiedRuntime> {
    if (backend.buffers === undefined) {
      backend.initializeBufferManager(nativeModelBufferManagerOptions);
    }
    const pool = await NanitePagePool.create(backend, {
      maxBytes: NANITE_DEFAULT_MAX_BYTES,
      coldEpochAge: 48,
    });
    let scene: NaniteSceneTable | undefined;
    let stylePool: NaniteFeatureStylePool | undefined;
    let cull: NaniteCullPipeline | undefined;
    let raster: NaniteRasterPass | undefined;
    let textureBank: NaniteTextureBank | undefined;
    let vis: NaniteVisibilityPass | undefined;
    let hzb: NaniteHzbPyramid | undefined;
    let feedback: NaniteFeedback | undefined;
    let viewUniforms: ModelViewUniforms | undefined;
    try {
      scene = NaniteSceneTable.create(backend, { maxBanks: pool.geometry.maxBanks });
      stylePool = new NaniteFeatureStylePool(backend, outlines);
      feedback = NaniteFeedback.create(backend);
      const initSettled = await Promise.allSettled([
        NaniteCullPipeline.create(backend, { maxBanks: pool.geometry.maxBanks }).then((v) => {
          cull = v;
        }),
        NaniteRasterPass.create(backend, pool, { compileOpaqueFallback: false }).then((v) => {
          raster = v;
          options?.onRasterReady?.((targetFormat?: GPUTextureFormat) => v.prepareGlass(targetFormat));
        }),
        NaniteTextureBank.create(backend, resources).then(async (tb) => {
          textureBank = tb;
          vis = await NaniteVisibilityPass.create(backend, pool, tb, {
            deferPbrPipelines: true,
            ...(options?.initialResolveVariant === undefined
              ? {}
              : { initialResolveVariant: options.initialResolveVariant }),
          });
        }),
        NaniteHzbPyramid.create(backend, { halfResolution: true }).then((v) => {
          hzb = v;
        }),
        ModelViewUniforms.create(backend).then((v) => {
          viewUniforms = v;
        }),
      ]);
      const initErr = initSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (initErr !== undefined) {
        throw initErr.reason;
      }
      const runtime = new NaniteUnifiedRuntime(
        backend,
        resources,
        pool,
        scene,
        stylePool,
        cull!,
        raster!,
        vis!,
        textureBank!,
        hzb!,
        feedback,
        viewUniforms!
      );
      backend.prepareIndexedDepth(runtime);
      return runtime;
    } catch (error) {
      viewUniforms?.destroy();
      feedback?.destroy();
      hzb?.destroy();
      vis?.destroy();
      textureBank?.destroy();
      raster?.destroy();
      cull?.destroy();
      stylePool?.destroy();
      scene?.destroy();
      pool.destroy();
      throw error;
    }
  }

  readonly ownsClusterVisBuffer = true;

  get drawSample(): NaniteDrawSample | undefined {
    return this._pickAndStats.drawSample;
  }

  set drawSample(value: NaniteDrawSample | undefined) {
    this._pickAndStats.drawSample = value;
  }

  get hasMountedTiles(): boolean {
    return this._pbrModels.size > 0;
  }

  get textureBank(): NaniteTextureBank {
    return this._textureBank;
  }

  inspectTextureDiagnostics(): NanitePbrTextureDiagnostics | undefined {
    return this._textureBank.hasMaterials ? this._textureBank.inspectDiagnostics() : undefined;
  }

  inspectGeometryStreamDiagnostics(): NaniteGeometryStreamDiagnostics | undefined {
    if (!this._mznStreamer.hasStreamingMeshes && this._pbrModels.size === 0) {
      return undefined;
    }
    const modeNames: readonly NaniteGeometryVisMode[] = ['lit', 'clusters', 'triangles', 'lod', 'pages'];
    const visMode = modeNames[this._vis.debugVisMode] ?? 'lit';
    return this._mznStreamer.inspectDiagnostics(visMode, this._vis.debugWireframe);
  }

  configureSvt(options: NaniteSvtControlOptions): void {
    if (!this._closed) {
      this._textureBank.configureSvt(options);
    }
  }

  configureGeometryDebug(options: NaniteGeometryDebugOptions): void {
    if (this._closed) {
      return;
    }
    let visModeCode: number | undefined;
    if (options.visMode !== undefined) {
      visModeCode =
        options.visMode === 'clusters'
          ? 1
          : options.visMode === 'triangles'
            ? 2
            : options.visMode === 'lod'
              ? 3
              : options.visMode === 'pages'
                ? 4
                : 0;
    }
    this._vis.setDebugOptions(visModeCode, options.wireframe);
    if (options.streamPaused !== undefined) {
      this._mznStreamer.setPaused(options.streamPaused);
    }
    if (options.evictDetailPages === true) {
      this._mznStreamer.evictAllDetailPages();
    }
    this._forceReselect = true;
    this._feedback.markDirty();
  }

  /**
   * Mount a clusterized PBR model directly into the unified Nanite page pool, scene table,
   * VisBuffer PBR resolve pass, and progressive streaming NaniteTextureBank.
   */
  mountPbrModel(options: UnifiedMountPbrModelOptions): Promise<MountedNanitePbrModel> {
    return mountNanitePbrModel(this._mountHost, options);
  }

  /**
   * Mount a unified `MZN v1` multi-level streaming model: registers zero-copy SI-meter `f32` `MZDR`
   * directories in `NaniteSceneTable`, installs Resource-Worker-prepacked `Page 0` roots in
   * `NanitePagePool`, binds 0..4 UV PBR/SVT/NTC materials, and delegates `Pages 1..P-1` streaming
   * to `MznPageStreamer` via Resource Worker OPFS + Range coalescing.
   */
  mountMznModel(options: UnifiedMountMznModelOptions): Promise<MountedNanitePbrModel> {
    return mountNaniteMznModel(this._mountHost, options);
  }

  get hasActiveInstances(): boolean {
    return this._scene.activeInstanceCount > 0;
  }

  get hasGlass(): boolean {
    return this._visibleGlassCount > 0 || this._styles.dynamicGlassCount > 0;
  }

  get hasActiveOutlines(): boolean {
    return this._styles.hasActiveOutlines;
  }

  get hasDynamicTransformMotion(): boolean {
    return this._dynamicControl.hasDynamicTransformMotion;
  }

  get stylePool(): NaniteFeatureStylePool {
    return this._stylePool;
  }

  get pagePool(): NanitePagePool {
    return this._pool;
  }

  get sceneTable(): NaniteSceneTable {
    return this._scene;
  }

  get cullPipeline(): NaniteCullPipeline {
    return this._cull;
  }

  get viewUniforms(): ModelViewUniforms {
    return this._viewUniforms;
  }

  prepareDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[]
  ): Promise<PreparedNaniteDestructionMask | undefined> {
    return this._dynamicControl.prepareDestructionMasks(modelId, targets);
  }

  applyPreparedDestructionMasks(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    return this._dynamicControl.applyPreparedDestructionMasks(prepared, masked);
  }

  applyDestructionMasksDirect(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    return this._dynamicControl.applyPreparedDestructionMasks(prepared, masked);
  }

  setDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[],
    masked: boolean
  ): Promise<StyleMutationOutcome> {
    return this._dynamicControl.setDestructionMasks(modelId, targets, masked);
  }

  clearDestructionMasks(modelId: number): StyleMutationOutcome {
    return this._dynamicControl.clearDestructionMasks(modelId);
  }

  releasePreparedDestructionMasks(prepared: PreparedNaniteDestructionMask): void {
    this._dynamicControl.releasePreparedDestructionMasks(prepared);
  }

  hasStyledModel(modelId: number): boolean {
    return this._dynamicControl.hasStyledModel(modelId);
  }

  applyModelFeatureStyles(
    modelId: number,
    entries: readonly NormalizedModelFeatureStyleEntry[]
  ): Promise<boolean> {
    return this._dynamicControl.applyModelFeatureStyles(modelId, entries);
  }

  clearModelFeatureStyles(
    modelId: number,
    targets?: readonly NormalizedModelStyleTarget[]
  ): Promise<boolean> {
    return this._dynamicControl.clearModelFeatureStyles(modelId, targets);
  }

  /** Configure scene-wide GPU explode effect across mounted Nanite tiles. */
  setExplodeEffect(
    options: NormalizedModelExplodeOptions | undefined,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): Promise<void> {
    return this._dynamicControl.setExplodeEffect(options, originEcef, upEcef, layerScale);
  }

  /**
   * Compile and activate a custom stateless FeatureTransformProgram across mounted Nanite tiles.
   * Compilation errors reject cleanly before mutating any active transform/cull state.
   */
  setFeatureTransformProgram(
    options: NormalizedFeatureTransformProgramOptions,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): Promise<void> {
    return this._dynamicControl.setFeatureTransformProgram(options, originEcef, upEcef, layerScale);
  }

  /** Update uniforms, Float64 origin anchor, boundsPolicy, or enabled flag of the active custom program. */
  updateFeatureTransformProgram(patch: FeatureTransformProgramPatch): Promise<void> {
    return this._dynamicControl.updateFeatureTransformProgram(patch);
  }

  /** Read-only mounted MZN model metadata for on-demand Resource Worker primitive fracturing. */
  getFractureTileContext(modelId: number):
    | {
        readonly kind: 'mzn';
        readonly assetId: string;
        readonly manifestUrl: string;
        readonly featureDescriptor: FeatureDescriptor | undefined;
        readonly components: readonly NaniteComponentMetadata[];
      }
    | undefined {
    const mzn = this._mznModels.get(modelId);
    if (mzn === undefined) {
      return undefined;
    }
    return {
      kind: 'mzn',
      assetId: mzn.assetId,
      manifestUrl: mzn.manifestUrl,
      featureDescriptor: mzn.featureDescriptor,
      components: mzn.components,
    };
  }

  /** Clear the active custom FeatureTransformProgram and restore explode / manual / identity state. */
  clearFeatureTransformProgram(): Promise<void> {
    return this._dynamicControl.clearFeatureTransformProgram();
  }

  /** Return live runtime diagnostics for the currently active Nanite FeatureTransformProgram, if any. */
  inspectFeatureTransformProgram(programId: number): FeatureTransformProgramRuntimeSnapshot | null {
    return this._dynamicControl.inspectFeatureTransformProgram(programId);
  }

  /** Bind an external GPU shatter spawn queue buffer into NaniteFeatureTransformPass. */
  setShatterSpawnBuffer(buffer: GPUBuffer | undefined): void {
    this._dynamicControl.setShatterSpawnBuffer(buffer);
  }

  /** Expose active stateful FeatureTransformProgram uniform buffer & stepping state for GpuShatterPass. */
  getStatefulSimulationFrame(): ReturnType<NaniteFeatureTransformPass['getStatefulSimulationFrame']> {
    return this._dynamicControl.getStatefulSimulationFrame();
  }

  /** Update shared explode origin/up/scale when models load or unload while transforms are active. */
  updateExplodeFrame(
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): void {
    this._dynamicControl.updateExplodeFrame(originEcef, upEcef, layerScale);
  }

  get totalBins(): number {
    return Math.min(this._cull.maxBins, this._pool.banks.length * NANITE_BINS_PER_BANK);
  }

  get poolOccupancyRatio(): number {
    return this._pool.occupancyRatio;
  }

  prepareGlass(targetFormat?: GPUTextureFormat): Promise<void> {
    return this._raster.prepareGlass(targetFormat);
  }

  /** Lazily ensure VisBuffer resolve & glass pipelines for a newly requested color format / TAA mode. */
  async prepareColorFormat(format: 'presentation' | 'hdr', temporal: boolean): Promise<void> {
    if (this._closed) {
      return;
    }
    const variant: 0 | 1 | 2 = format === 'hdr' ? (temporal ? 2 : 1) : 0;
    const work: Promise<void>[] = [this._vis.ensureResolveVariant(variant)];
    if (this.hasGlass) {
      work.push(this._raster.prepareGlass(format === 'hdr' ? 'rgba16float' : this._backend.format));
    }
    await Promise.all(work);
  }

  setColorScale(scale: number): void {
    this._colorScale = scale;
  }

  get diagnostics() {
    return {
      pool: this._pool.diagnostics,
      scene: this._scene.diagnostics,
      visibleCapacity: this._cull.maxVisibleClusters,
      feedbackSnapshots: this._feedback.snapshots,
      fineResources: 0,
      queuedDetailPages: this._mznStreamer.pendingInstallCount,
      readingDetailBatches: 0,
      readyDetailPages: 0,
      cpuFallbackComponents: 0,
      errors: 0,
    };
  }

  prepareFrame(camera: Camera, rasterView: FrameView): void {
    if (this._closed) {
      return;
    }
    // Release any initial-pin grace detail pages whose submission serial has elapsed even if the camera stopped.
    this._mznStreamer.releaseExpiredInitialPins(this._backend.frameSubmissionSerial);
    // Frame-budgeted GPU installation of Resource-Worker-prepacked MZN detail pages.
    this._mznStreamer.drainPendingInstalls();
    const base = camera.frameView;
    this._baseView = base;
    this._rasterView = rasterView;
    this.interactiveClusterView = camera.isNavigationView;
    this._viewUniforms.prepareFrame(rasterView);

    const height = this._backend.height;
    const baseViewChanged =
      this._lastBaseViewRev !== base.viewRevision ||
      this._lastBaseProjRev !== base.projectionRevision ||
      this._lastPhysicalHeight !== height;

    const spatialRev = this._dynamicControl.spatialTransformRevision;
    const spatialTransformChanged = this._lastFineSelectionSpatialRev !== spatialRev;
    if (baseViewChanged || spatialTransformChanged) {
      const volume = camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
      if (baseViewChanged) {
        for (let i = 0; i < 6; i++) {
          const src = volume.planes[i]!;
          const dst = this._planes[i]!;
          dst.x = src.x;
          dst.y = src.y;
          dst.z = src.z;
          dst.w = src.w;
        }
        this._camPos.x = base.positionWC.x;
        this._camPos.y = base.positionWC.y;
        this._camPos.z = base.positionWC.z;
        this._camForward.x = camera.directionWC.x;
        this._camForward.y = camera.directionWC.y;
        this._camForward.z = camera.directionWC.z;
        this._cullNear = camera.frustum.near;
        this._cullProjY = base.projection[5]!;
        this._cullOrtho = base.depthConvention === 'reverse-z-finite-orthographic';
      }
      this._lastFineSelectionSpatialRev = spatialRev;
    }

    const now = performance.now();
    this._pool.reclaimIdleTailBanks(now);
    if (this._textureBank.hasMaterials) {
      this._textureBank.updateStreaming(base.positionWC, this._cullProjY, height, now, this._planes);
      this._textureBank.pumpUploads(now);
      this._textureBank.tickMipFade(now);
    }
  }

  encode(encoder: GPUCommandEncoder): void {
    if (this._closed || this._baseView === undefined || this._rasterView === undefined) {
      return;
    }
    this._textureBank.encodeNtcDecodes(encoder);
    const base = this._baseView;
    const height = this._backend.height;
    this._scene.updateCurrentViewTransform(this._rasterView.relativeViewProjection);
    this._flushTx = this._scene.flush(encoder);
    this._stylePool.flush(encoder);
    if (this._dynamicControl.encodeTransformPass(encoder, performance.now())) {
      this._forceReselect = true;
    }

    const viewRev = base.viewRevision;
    const projRev = base.projectionRevision;
    const residencyRev = this._scene.residencyRevision;
    const activeRev = this._scene.activeInstanceRevision;
    const capRev = this._cull.bindingRevision;
    const bankRev = this._pool.bankRevision;
    const styleRev = this._stylePool.bindingRevision;

    if (this._cull.consumeTraversalRetryNeeded()) {
      this._forceReselect = true;
    }

    const needsSelect =
      this._forceReselect ||
      this._lastBaseViewRev !== viewRev ||
      this._lastBaseProjRev !== projRev ||
      this._lastPhysicalHeight !== height ||
      this._lastResidencyRev !== residencyRev ||
      this._lastActiveRev !== activeRev ||
      this._lastCapRev !== capRev ||
      this._lastBankRev !== bankRev ||
      this._lastStyleRev !== styleRev;

    if (needsSelect) {
      this._cullInputCamPosScratch.x = this._camPos.x;
      this._cullInputCamPosScratch.y = this._camPos.y;
      this._cullInputCamPosScratch.z = this._camPos.z;
      this._cullInputCamFwdScratch.x = this._camForward.x;
      this._cullInputCamFwdScratch.y = this._camForward.y;
      this._cullInputCamFwdScratch.z = this._camForward.z;
      for (let i = 0; i < 6; i++) {
        const src = this._planes[i]!;
        const dst = this._cullInputPlanesScratch[i]!;
        dst.x = src.x;
        dst.y = src.y;
        dst.z = src.z;
        dst.w = src.w;
      }
      this._cullInputScratch.near = this._cullNear;
      this._cullInputScratch.projectionY = this._cullProjY;
      this._cullInputScratch.physicalHeight = Math.max(1, height);
      this._cullInputScratch.orthographic = this._cullOrtho;
      this._latestCullInput = this._cullInputScratch;
      this._cutRebuiltThisFrame = true;
      this._pendingHistoryCommit = true;
      this.clusterOcclusionRevision++;
      this._feedback.markDirty();
      this._forceReselect = false;
      this._lastBaseViewRev = viewRev;
      this._lastBaseProjRev = projRev;
      this._lastPhysicalHeight = height;
      this._lastResidencyRev = residencyRev;
      this._lastActiveRev = activeRev;
      this._lastCapRev = capRev;
      this._lastBankRev = bankRev;
      this._lastStyleRev = styleRev;
    } else {
      this._cutRebuiltThisFrame = false;
      if (this._hasHzbHistory || this._hadSubmittedFrame) {
        this._feedback.encodeCopy(encoder, this._scene, performance.now());
      }
    }

    this._viewUniforms.writeUniforms();
    this._raster.bindScene(
      this._cull.getRasterBindings(this._pool, this._scene, this._viewUniforms, this._stylePool.buffer)
    );
  }

  prepareClusterVisibility(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView
  ): boolean {
    if (this._hzb.ensureForDepth(depth)) {
      this._hasHzbHistory = false;
      this._cull.invalidateCommittedHistory();
    }
    this._vis.ensureForDepth(depth);
    const cullInput = this._latestCullInput;
    const pyramidView = this._hzb.pyramidView;
    if (cullInput === undefined || pyramidView === undefined) {
      return false;
    }
    let historyValid =
      this._hasHzbHistory && Cartesian3.distanceSquared(frameView.positionWC, this._hzbEye) <= 100 * 100;
    for (let axis = 0; historyValid && axis < 3; axis++) {
      const a = frameView.viewMatrix;
      const b = this._hzbViewMatrix;
      const dot = a[axis]! * b[axis]! + a[axis + 4]! * b[axis + 4]! + a[axis + 8]! * b[axis + 8]!;
      historyValid = dot >= 0.25881904510252074;
    }
    this._frameCommitHistory = true;
    this._pendingHistoryCommit = false;
    const explodeCull = this._dynamicControl.getExplodeCullParams(
      this._hasHzbHistory,
      this._hzbTransformRevision,
      this._hzbResidencyRevision,
      this._hzbActiveInstanceRevision
    );
    this._cullInputScratch.currentRelativeViewProjection = frameView.relativeViewProjection;
    this._cullInputScratch.currentCameraWC = frameView.positionWC;
    this._cull.encodeMainCullAndBin(
      encoder,
      this._pool,
      this._scene,
      pyramidView,
      this._cullInputScratch,
      {
        relativeViewProjection: historyValid ? this._hzbViewProjection : frameView.relativeViewProjection,
        cameraWC: historyValid ? this._hzbEye : frameView.positionWC,
        depthWidth: depth.width,
        depthHeight: depth.height,
        historyValid,
      },
      this.hasGlass,
      this._frameCommitHistory,
      this.hasActiveOutlines,
      this._styles.maxFeatureBoundExpandMeters,
      this._stylePool.buffer,
      explodeCull,
      this._dynamicControl.spatialTransformRevision
    );
    return historyValid;
  }

  buildClusterRecovery(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot, frameView: FrameView): void {
    this._hzb.ensureForDepth(depth);
    this._vis.ensureForDepth(depth);
    const cullInput = this._latestCullInput;
    if (cullInput === undefined) {
      return;
    }
    const explodeCull = this._dynamicControl.getExplodeCullParams(
      this._hasHzbHistory,
      this._hzbTransformRevision,
      this._hzbResidencyRevision,
      this._hzbActiveInstanceRevision
    );
    this._cullInputScratch.currentRelativeViewProjection = frameView.relativeViewProjection;
    this._cullInputScratch.currentCameraWC = frameView.positionWC;
    this._cull.encodePostCullAndGlass(
      encoder,
      this._pool,
      this._scene,
      this._hzb,
      this._cullInputScratch,
      {
        relativeViewProjection: frameView.relativeViewProjection,
        cameraWC: frameView.positionWC,
        depthWidth: depth.width,
        depthHeight: depth.height,
        historyValid: true,
      },
      this.hasGlass,
      this._hadGlassLastClassify,
      this._frameCommitHistory,
      this._styles.maxFeatureBoundExpandMeters,
      this._stylePool.buffer,
      explodeCull
    );
    this._hadGlassLastClassify = this.hasGlass;
    this._hzbBuiltThisFrame = true;
    Matrix4.clone(frameView.relativeViewProjection, this._pendingHzbViewProjection);
    Matrix4.clone(frameView.viewMatrix, this._pendingHzbViewMatrix);
    Cartesian3.clone(frameView.positionWC, this._pendingHzbEye);
    if (this._hasHzbHistory || this._hadSubmittedFrame) {
      this._feedback.encodeCopy(encoder, this._scene, performance.now());
    }
  }

  encodeVisMain(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    temporal: TemporalGeometry | undefined,
    reusingVisibility: boolean
  ): void {
    const rasterView = this._rasterView ?? frameView;
    this._vis.encodeVisMain(
      encoder,
      depth,
      this._cull,
      this._scene,
      this._stylePool,
      this._viewUniforms,
      rasterView,
      temporal,
      reusingVisibility,
      this._colorScale,
      this._cutRebuiltThisFrame,
      this._hadSubmittedFrame,
      this._backend.frameSubmissionSerial + 1
    );
  }

  encodeVisPost(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._vis.encodeVisPost(encoder, depth);
  }

  encodeVisClassify(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._vis.encodeVisClassify(encoder, depth);
  }

  captureClusterHistoryHzb(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    force: boolean
  ): void {
    const resized = this._hzb.ensureForDepth(depth);
    if (resized && !force) {
      return;
    }
    const pass = encoder.beginComputePass({ label: 'nanite.hzbHistory' });
    if (force) {
      this._hzb.encodeBuild(pass);
    } else {
      this._hzb.encodeBuildIndirect(
        pass,
        this._cull.indirectArgsBuffer,
        this._cull.hzbRefreshDispatchOffsetBytes
      );
    }
    pass.end();
    this._hzbBuiltThisFrame = true;
    Matrix4.clone(frameView.relativeViewProjection, this._pendingHzbViewProjection);
    Matrix4.clone(frameView.viewMatrix, this._pendingHzbViewMatrix);
    Cartesian3.clone(frameView.positionWC, this._pendingHzbEye);
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: NaniteSurfacePhase = 'all'
  ): void {
    if (!this.hasActiveInstances) {
      return;
    }
    if (phase === 'resolve') {
      this._vis.encodeResolve(pass, colorFormat, temporal !== undefined);
      return;
    }
    this._ensureRasterUniform(temporal);
    this._raster.encodeOpaque(pass, colorFormat, temporal !== undefined, phase === 'post' ? 'post' : 'main');
  }

  encodeGlass(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    collectGroup: GPUBindGroup,
    temporal: TemporalGeometry | undefined
  ): void {
    if (!this.hasGlass) {
      return;
    }
    this._ensureRasterUniform(temporal);
    this._raster.encodeGlass(pass, colorFormat, collectGroup);
  }

  encodePick(pick: PickDraws): void {
    if (!this.hasMountedTiles) {
      return;
    }
    this._pickAndStats.encodePick(this._vis, this._raster, this.hasGlass, pick);
  }

  requestDrawStatistics(): void {
    this._pickAndStats.requestDrawStatistics(this._closed);
  }

  encodeDrawStatistics(encoder: GPUCommandEncoder): void {
    this._pickAndStats.encodeDrawStatistics(encoder, this._cull.hzbStateBuffer);
  }

  settle(submitted: boolean): void {
    this._textureBank.settle(submitted);
    this._flushTx?.settle(submitted);
    this._flushTx = undefined;
    this._stylePool.settle(submitted);
    this._dynamicControl.settle(submitted);
    this._surfaceUniformWritten = false;
    this._cull.settleHistoryCommit(submitted && this._frameCommitHistory);
    this._cull.settleDepthReadback(submitted);
    if (!submitted && this._frameCommitHistory) {
      this._pendingHistoryCommit = true;
    }
    this._frameCommitHistory = false;

    if (submitted) {
      this._hadSubmittedFrame = true;
      if (this._hzbBuiltThisFrame) {
        Matrix4.clone(this._pendingHzbViewProjection, this._hzbViewProjection);
        Matrix4.clone(this._pendingHzbViewMatrix, this._hzbViewMatrix);
        Cartesian3.clone(this._pendingHzbEye, this._hzbEye);
        this._hasHzbHistory = true;
        this._hzbTransformRevision = this._dynamicControl.spatialTransformRevision;
        this._hzbResidencyRevision = this._scene.residencyRevision;
        this._hzbActiveInstanceRevision = this._scene.activeInstanceRevision;
        this._scene.commitHzbView(this._hzbViewProjection);
      }
      this._feedback.onSubmitted(
        this._scene,
        this._backend.frameSubmissionSerial,
        performance.now(),
        this._feedbackCallbacks
      );
    } else {
      if (this._cutRebuiltThisFrame) {
        this._forceReselect = true;
      }
      this._feedback.cancelEncoded();
    }
    this._pickAndStats.settleDrawStatistics(
      submitted,
      this._backend.frameSubmissionSerial,
      () => this._closed
    );
    this._hzbBuiltThisFrame = false;
  }

  async destroy(): Promise<void> {
    if (this._closed) {
      return;
    }
    this._closed = true;
    for (const pbrModel of Array.from(this._pbrModels)) {
      pbrModel.destroy();
    }
    this._mznStreamer.destroy();
    await this._feedback.whenIdle();
    await this._pickAndStats.destroy();
    await this._dynamicControl.destroy();
    this._vis.destroy();
    this._textureBank.destroy();
    this._raster.destroy();
    this._cull.destroy();
    this._hzb.destroy();
    this._feedback.destroy();
    this._stylePool.destroy();
    this._scene.destroy();
    this._pool.destroy();
    this._viewUniforms.destroy();
    this._backend.releaseIndexedDepth(this);
  }

  private _ensureRasterUniform(temporal: TemporalGeometry | undefined): void {
    if (this._surfaceUniformWritten || this._rasterView === undefined) {
      return;
    }
    this._surfaceUniformWritten = true;
    const prevView = temporal?.history.valid
      ? temporal.history.previousRelativeViewProjection
      : this._rasterView.relativeViewProjection;
    this._scene.updatePreviousViewTransformAndUpload(prevView);
    this._raster.writeFrameUniform(
      temporal,
      this._colorScale,
      this._cutRebuiltThisFrame,
      this._hadSubmittedFrame,
      this._scene.transformStride,
      this.totalBins,
      this._backend.frameSubmissionSerial + 1
    );
  }
}
