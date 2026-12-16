import { BoundingSphere, Cartesian3, Matrix3, Matrix4 } from '@cesium/core';
import type { CullingVolume } from '@cesium/core';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import { MeshoptGpuDecoder, type MeshoptGpuInput } from '../../../gpu/codecs/MeshoptGpuDecoder.js';
import type { UniformPageSet } from '../../../gpu/UniformPageSet.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { NaniteSurfacePhase } from '../../../pipeline/contracts/SceneGeometryWork.js';
import type { ResourceClient, ResourceOperation } from '../../../resources/ResourceClient.js';
import type { NaniteLoaderGroup } from '../../../resources/NaniteLoaderGroup.js';
import type { Camera } from '../../../scene/Camera.js';
import type { NativeGeometryData } from '../../../../shared/nanite/NativeGeometry.js';
import {
  nativeLodClusterStride,
  nativeLodClusterCount,
  type NativeLodDirectory,
} from '../../../../shared/nanite/NativeLodDirectory.js';
import {
  maximumMzttOpenGroup,
  type MzttReadRequest,
  type PreparedMzttTile,
} from '../../../../shared/nanite/MzttTile.js';
import type { NativePreparedBlock } from '../../../../shared/nanite/NativePreparedRoots.js';
import type {
  DecodedFeatureBounds,
  FeatureDescriptor,
  NativePreparedPageRoutes,
  NativeStreamPageRequest,
  NativeStreamPageResult,
  NativeStreamResult,
} from '../../../../shared/nanite/NativeStream.js';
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
import type { NaniteDrawSample } from '../../../../shared/protocol/SceneProtocol.js';
import { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { OutlineGroupRegistry } from '../../model/OutlineGroupRegistry.js';
import { StaticModelProgram } from '../../model/StaticModelProgram.js';
import type { PickDraws } from '../../picking/PickPass.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import { NativeRootPrimitive } from '../NativeRootPrimitive.js';
import { nativeModelBufferManagerOptions } from '../prepareNativeStorage.js';
import type { ResolveMztt } from '../mztt/MzttPick.js';
import type { MzttDetailCandidate, TileComponent } from '../mztt/readTilePlacement.js';
import type { ResidentTile } from '../mztt/TileGpuResidency.js';
import {
  NaniteCullPipeline,
  type NaniteCullViewInput,
  type NaniteExplodeCullParams,
} from './NaniteCullPipeline.js';
import { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import { NaniteFeedback, type NaniteFeedbackCallbacks } from './NaniteFeedback.js';
import { NaniteHzbPyramid } from './NaniteHzbPyramid.js';
import {
  NaniteStyleController,
  type PreparedNaniteDestructionMask,
  type StyleMutationOutcome,
  type StyleResidentPageInfo,
} from './NaniteStyleController.js';
import {
  NANITE_BINS_PER_BANK,
  NANITE_DEFAULT_MAX_BYTES,
  NANITE_POOL_HIGH_WATERMARK,
  NANITE_RELAXED_TILE_RETIRE_DELAY_MS,
} from './NaniteLimits.js';
import {
  NanitePagePool,
  type NaniteBatchInstallItem,
  type NaniteBatchInstallTransaction,
  type NanitePoolPageOwner,
  type ReservedPage,
  type ResidentPageHandle,
  type ResolvedVertexTarget,
} from './NanitePagePool.js';
import { NaniteRasterPass } from './NaniteRasterPass.js';
import { NaniteVisibilityPass } from './NaniteVisibilityPass.js';
import {
  NaniteSceneTable,
  buildBootstrapRootDirectory,
  computeQuantizedClusterBoxes,
  type NaniteInstanceHandle,
  type NaniteResourceHandle,
  type NaniteSceneFlushTransaction,
} from './NaniteSceneTable.js';

const MIB = 1024 * 1024;
const OPENING_PIXELS = 2;
const CLOSING_PIXELS = 1;
const INITIAL_OPEN_GROUP = 2;
const BURST_RECOVERY_WINDOW_MS = 1000;
const OUTSIDE_RETENTION_MS = 2000;
const MAXIMUM_OUTSIDE_ENTRIES = 32;
const RELAXED_MAXIMUM_OUTSIDE_ENTRIES = 256;
const MAX_ROOT_BATCH_PAGES = 32;
const MAX_DETAIL_FETCH_PAGES = 12;
const MAX_DETAIL_BATCH_BYTES = 8 * MIB;
const MAX_DETAIL_INSTALLS_PER_FRAME = 4;
const BURST_DETAIL_INSTALLS_PER_FRAME = 6;
const ACTIVE_STYLE_DETAIL_INSTALLS_PER_FRAME = 2;
const MAX_DETAIL_INSTALL_MS_PER_FRAME = 1.2;
const BURST_DETAIL_INSTALL_MS_PER_FRAME = 1.5;
const ACTIVE_STYLE_DETAIL_INSTALL_MS_PER_FRAME = 1.0;
const STEADY_DETAIL_BYTES_PER_FRAME = 512 * 1024;
const BURST_DETAIL_BYTES_PER_FRAME = 1024 * 1024;
const ACTIVE_STYLE_DETAIL_BYTES_PER_FRAME = 512 * 1024;
const MAX_ACTIVE_STYLE_FINE_OPEN_GROUPS = 2;
const MAX_ACTIVE_STYLE_FINE_OPEN_QUOTA = 4;
const MAX_ACTIVE_STYLE_READY_DETAIL_BACKLOG = 16;
const INITIAL_SOURCE_STAGING_BYTES = 1 * MIB;
const MAX_SOURCE_STAGING_BYTES = 4 * MIB;
const SOURCE_STAGING_RING_SLOTS = 3;
const PRIORITY_KEY_DEP_STRIDE = 2251799813685248; // 2^51
const PRIORITY_KEY_PRIO_STRIDE = 134217728; // 2^27
const PRIORITY_KEY_SCORE_STRIDE = 4096; // 2^12
const EVICTED_RELOAD_COOLDOWN_MS = 3500;
const EVICTED_RESET_MOVE_DIST_SQ = 20 * 20;
const EVICTED_RESET_FORWARD_DOT = 0.9;

type PreparedRow = Extract<NativeStreamResult, { kind: 'preparedRoots' }>['rows'][number];

interface UnifiedPlacement {
  readonly component: number;
  readonly bootInst: NaniteInstanceHandle;
  readonly modelMatrix: Matrix4;
  readonly color: readonly [number, number, number, number];
  readonly cullMode: 0 | 1 | 2;
  readonly blend: boolean;
  readonly bounds: BoundingSphere;
  readonly error: number;
  fineInst?: NaniteInstanceHandle | undefined;
}

interface ResidentDetailPage {
  readonly handle: ResidentPageHandle;
  installedSerial: number;
  initialPin: boolean;
  readonly pinnedDeps: ResidentDetailPage[];
  readonly vertexStart: number;
  readonly clusterStarts: Uint32Array;
}

interface UnifiedFineEntry {
  readonly tile: MountedTile;
  readonly row: number;
  readonly geometry: number;
  readonly placements: UnifiedPlacement[];
  readonly pageOwner: NanitePoolPageOwner;
  score: number;
  openPriority: number;
  singleOpen: boolean;
  opening?: AbortController | undefined;
  key?: string | undefined;
  directory?: NativeLodDirectory | undefined;
  routing?: NativePreparedPageRoutes | undefined;
  resource?: NaniteResourceHandle | undefined;
  pages: (ResidentDetailPage | undefined)[];
  wantedMask: Uint32Array;
  usedMask: Uint32Array;
  pagePriority: Uint32Array;
  readonly queuedPages: Set<number>;
  readonly inflightPages: Set<number>;
  readonly evictedUntilMs: Map<number, number>;
  error?: unknown;
  retired: boolean;
}

interface MountedTile {
  readonly modelId: number | undefined;
  readonly request: MzttReadRequest;
  readonly catalog: NativePreparedBlock | undefined;
  readonly featureDescriptor: FeatureDescriptor | undefined;
  readonly components: readonly TileComponent[];
  readonly pickResolve: ResolveMztt;
  readonly loader: NaniteLoaderGroup;
  readonly bootResources: NaniteResourceHandle[];
  readonly bootResByGeom: Map<number, NaniteResourceHandle>;
  readonly bootPages: ResidentPageHandle[];
  readonly bootPageByGeom: Map<number, ResidentPageHandle>;
  geomMaxHalfByGeom?: Map<number, readonly [number, number, number]>;
  nodeCentroidByGeom?: Map<number, { readonly quantHeader: Float32Array; readonly words: Uint32Array }>;
  refitEdgeWidthBytes?: 2 | 4;
  refitEdgeWords?: Uint32Array;
  refitByGeom?: Map<
    number,
    {
      readonly childCount: number;
      readonly leafMetaWords: Uint32Array;
      readonly firstEdge: number;
    }
  >;
  transformActive: boolean;
  readonly bootInstances: {
    readonly component: number;
    readonly geometry: number;
    readonly modelMatrix: Matrix4;
    readonly handle: NaniteInstanceHandle;
    readonly blend: boolean;
    readonly alpha: number;
    fineEntry?: UnifiedFineEntry | undefined;
  }[];
  readonly fineEntries: UnifiedFineEntry[];
  readonly fineByRow: Map<number, UnifiedFineEntry>;
  readonly fineEntriesByGeom: Map<number, UnifiedFineEntry[]>;
  readonly openGroups: Map<AbortController, Promise<void>>;
  lastFineGroupMs: number | undefined;
  next?: UnifiedFineEntry | undefined;
  visible: boolean;
  destroyed: boolean;
}

interface ReadyDetailItem {
  readonly entry: UnifiedFineEntry;
  readonly pageIndex: number;
  readonly result: NativeStreamPageResult;
}

export interface UnifiedMountTileOptions {
  readonly modelId?: number;
  readonly featureDescriptor?: FeatureDescriptor | undefined;
  readonly prepared: PreparedMzttTile;
  readonly request: MzttReadRequest;
  readonly catalog: NativePreparedBlock | undefined;
  readonly components: readonly TileComponent[];
  readonly detailCandidates: readonly MzttDetailCandidate[];
  readonly pickResolve: ResolveMztt;
  readonly loader: NaniteLoaderGroup;
  readonly signal: AbortSignal;
  readonly prepareIndexedGlass?: (primitive: NativeRootPrimitive, signal: AbortSignal) => Promise<void>;
}

/**
 * Scene-wide unified Nanite GPU runtime coordinating pooled 16 KiB compact cluster chunks,
 * flat SceneTable state, single-pass GPU LOD, 3-phase HZB occlusion, OIT glass, and picking.
 */
export class NaniteUnifiedRuntime {
  clusterOcclusionRevision = 0;
  interactiveClusterView = false;
  drawSample: NaniteDrawSample | undefined;

  private readonly _tiles = new Set<MountedTile>();
  private readonly _activeFineEntries = new Set<UnifiedFineEntry>();
  private readonly _recentlyOutside = new Map<UnifiedFineEntry, number>();
  private _nextOutsideExpiry = Infinity;

  private readonly _instanceToFine = new Map<number, UnifiedFineEntry>();
  private readonly _instanceMeta = new Map<
    number,
    { readonly component: number; readonly resolve: ResolveMztt }
  >();
  private _slotPageIndex = new Int32Array(32_768).fill(-1);
  private _slotLocalCluster = new Uint16Array(32_768);

  private readonly _queuedDetailPages = new Map<UnifiedFineEntry, Set<number>>();
  private readonly _activeDetailReads = new Set<ResourceOperation<NativeStreamResult>>();
  private readonly _inflightBatchesByLoader = new Map<NaniteLoaderGroup, number>();
  private _detailFetchScheduled = false;
  private readonly _readyDetailPages: ReadyDetailItem[] = [];
  private _decodedDetailReady:
    | {
        readonly picked: readonly ReadyDetailItem[];
        readonly decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>>;
        readonly subBytes: number;
      }
    | undefined;
  private _pendingFrameDetailInstall:
    | {
        readonly tx: NaniteBatchInstallTransaction;
        readonly preparedItems: readonly {
          readonly item: ReadyDetailItem;
          readonly rangeIndex: number;
          readonly reserved: ReservedPage;
          readonly pinnedDeps: ResidentDetailPage[];
        }[];
        readonly decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>> | undefined;
        readonly stagingBacking: ManagedBufferBacking | undefined;
      }
    | undefined;
  private _detailDrainScheduled = false;
  private _detailDrainPromise: Promise<void> | undefined;
  private _detailInstallsThisFrame = 0;
  private _detailInstallMsThisFrame = 0;
  private _detailInstallBytesThisFrame = 0;
  private _burstUntilMs = 0;
  private readonly _sourceStagingRing: ({ backing: ManagedBufferBacking; size: number } | undefined)[] =
    Array.from({ length: SOURCE_STAGING_RING_SLOTS }, () => undefined);
  private _sourceStagingCursor = 0;
  private _sourceUploadScratch = new Uint8Array(INITIAL_SOURCE_STAGING_BYTES);

  private _decoder: MeshoptGpuDecoder | undefined;
  private _decoderPromise: Promise<MeshoptGpuDecoder> | undefined;
  private _surfaceProgram: StaticModelProgram | undefined;
  private _glassProgram: StaticModelProgram | undefined;
  private _placementPages: UniformPageSet | undefined;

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
  private _spatialTransformRevision = 0;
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
  private readonly _tmpMat3 = new Matrix3();

  private _drawStatsBacking: ManagedBufferBacking | undefined;
  private _drawStatsRequested = false;
  private _drawStatsEncoded = false;
  private _drawStatsMapping: Promise<void> | undefined;
  private _drawStatsDeferredRelease = false;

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
      const entry = this._instanceToFine.get(instance.instanceId);
      if (entry === undefined || entry.retired || pageIndex >= entry.pages.length) {
        return;
      }
      const wIdx = pageIndex >>> 5;
      const bit = (1 << (pageIndex & 31)) >>> 0;
      if (wIdx < entry.wantedMask.length) {
        if (wanted) {
          entry.wantedMask[wIdx] = (entry.wantedMask[wIdx]! | bit) >>> 0;
        }
        if (used) {
          entry.usedMask[wIdx] = (entry.usedMask[wIdx]! | bit) >>> 0;
        }
      }
      const prio = priority ?? 0;
      if (prio > 0 && pageIndex < entry.pagePriority.length) {
        const clampedPrio = prio >>> 0;
        if (clampedPrio > entry.pagePriority[pageIndex]!) {
          entry.pagePriority[pageIndex] = clampedPrio;
        }
      }
    },
    onComplete: (submissionSerial) => {
      if (!this._closed) {
        this._applyFeedback(submissionSerial);
      }
    },
  };

  private readonly _styles: NaniteStyleController;
  private _transformPass: NaniteFeatureTransformPass | undefined;
  private _transformPassPromise: Promise<NaniteFeatureTransformPass> | undefined;
  private _shatterSpawnBuffer: GPUBuffer | undefined;
  private _explodeOptions: NormalizedModelExplodeOptions | undefined;
  private _explodeOriginEcef: readonly [number, number, number] = [0, 0, 0];
  private _explodeUpEcef: readonly [number, number, number] = [0, 0, 1];
  private _explodeLayerScale = 180;
  private _dynamicTransformMotion = false;
  private _pendingDynamicMutation = false;
  private _poolSaturated = false;
  private _evictedSuppressionCount = 0;
  private readonly _evictResetCamPos = new Cartesian3();
  private readonly _evictResetCamForward = new Cartesian3(0, 0, -1);
  private _evictResetCamValid = false;
  private readonly _explodedFineSphere = new BoundingSphere();
  private readonly _explodedLodSphere = new BoundingSphere();
  private readonly _explodeCullScratch: {
    enabled: boolean;
    mode: 0 | 1 | 2;
    progress: number;
    radius: number;
    spin: number;
    scale: number;
    originEcef: readonly [number, number, number];
    upEcef: readonly [number, number, number];
    layerHeightScale: number;
    manualExpandMeters: number;
    dynNodeBoundsPrevSame: boolean;
    customUnboundedFallback: boolean;
  } = {
    enabled: false,
    mode: 0,
    progress: 0,
    radius: 0,
    spin: 0,
    scale: 1,
    originEcef: [0, 0, 0],
    upEcef: [0, 0, 1],
    layerHeightScale: 180,
    manualExpandMeters: 0,
    dynNodeBoundsPrevSame: true,
    customUnboundedFallback: false,
  };
  private _customProgramActive = false;
  private _customProgramPolicy: NormalizedFeatureBoundsPolicy | undefined;
  private _customProgramModelIds: readonly number[] | undefined;
  private _hzbTransformRevision = -1;
  private _hzbResidencyRevision = -1;
  private _hzbActiveInstanceRevision = -1;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _pool: NanitePagePool,
    private readonly _scene: NaniteSceneTable,
    private readonly _stylePool: NaniteFeatureStylePool,
    private readonly _cull: NaniteCullPipeline,
    private readonly _raster: NaniteRasterPass,
    private readonly _vis: NaniteVisibilityPass,
    private readonly _hzb: NaniteHzbPyramid,
    private readonly _feedback: NaniteFeedback,
    private readonly _viewUniforms: ModelViewUniforms
  ) {
    this._styles = new NaniteStyleController(
      _stylePool,
      _pool,
      _scene,
      _resources,
      () => _backend.frameSubmissionSerial + 1,
      (outcome) => this._applyStyleMutationOutcome(outcome),
      () => this._ensureTransformPass()
    );
  }

  static async create(
    backend: WebGPUBackend,
    resources: ResourceClient,
    outlines?: OutlineGroupRegistry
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
    let vis: NaniteVisibilityPass | undefined;
    let hzb: NaniteHzbPyramid | undefined;
    let feedback: NaniteFeedback | undefined;
    let viewUniforms: ModelViewUniforms | undefined;
    try {
      scene = NaniteSceneTable.create(backend, { maxBanks: pool.geometry.maxBanks });
      stylePool = new NaniteFeatureStylePool(backend, outlines);
      cull = await NaniteCullPipeline.create(backend, { maxBanks: pool.geometry.maxBanks });
      raster = await NaniteRasterPass.create(backend, pool);
      vis = await NaniteVisibilityPass.create(backend, pool);
      hzb = await NaniteHzbPyramid.create(backend, { halfResolution: true });
      feedback = NaniteFeedback.create(backend);
      viewUniforms = await ModelViewUniforms.create(backend);
      const runtime = new NaniteUnifiedRuntime(
        backend,
        resources,
        pool,
        scene,
        stylePool,
        cull,
        raster,
        vis,
        hzb,
        feedback,
        viewUniforms
      );
      backend.prepareIndexedDepth(runtime);
      return runtime;
    } catch (error) {
      viewUniforms?.destroy();
      feedback?.destroy();
      hzb?.destroy();
      vis?.destroy();
      raster?.destroy();
      cull?.destroy();
      stylePool?.destroy();
      scene?.destroy();
      pool.destroy();
      throw error;
    }
  }

  readonly ownsClusterVisBuffer = true;

  get hasMountedTiles(): boolean {
    return this._tiles.size > 0;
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
    return this._dynamicTransformMotion;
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
    if (this._closed) {
      return Promise.resolve(undefined);
    }
    return this._styles.prepareDestructionMasks(modelId, targets);
  }

  applyPreparedDestructionMasks(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    const outcome = this._styles.applyPreparedDestructionMasks(prepared, masked);
    this._applyDestructionMaskOutcome(outcome);
    return outcome;
  }

  applyDestructionMasksDirect(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    return this.applyPreparedDestructionMasks(prepared, masked);
  }

  async setDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[],
    masked: boolean
  ): Promise<StyleMutationOutcome> {
    const outcome = await this._styles.setDestructionMasks(modelId, targets, masked);
    this._applyStyleMutationOutcome(outcome);
    return outcome;
  }

  clearDestructionMasks(modelId: number): StyleMutationOutcome {
    const outcome = this._styles.clearDestructionMasks(modelId);
    this._applyStyleMutationOutcome(outcome);
    return outcome;
  }

  releasePreparedDestructionMasks(prepared: PreparedNaniteDestructionMask): void {
    this._styles.releasePreparedDestructionMasks(prepared);
  }

  hasStyledModel(modelId: number): boolean {
    return this._styles.hasModel(modelId);
  }

  async applyModelFeatureStyles(
    modelId: number,
    entries: readonly NormalizedModelFeatureStyleEntry[]
  ): Promise<boolean> {
    if (this._closed || !this._styles.hasModel(modelId)) {
      return false;
    }
    const outcome = await this._styles.applyEntries(modelId, entries);
    if (outcome.occlusionDirty || outcome.styleDirty) {
      this._spatialTransformRevision++;
    }
    this._applyStyleMutationOutcome(outcome);
    return true;
  }

  async clearModelFeatureStyles(
    modelId: number,
    targets?: readonly NormalizedModelStyleTarget[]
  ): Promise<boolean> {
    if (this._closed || !this._styles.hasModel(modelId)) {
      return false;
    }
    const outcome = await this._styles.clearModel(modelId, targets);
    if (outcome.occlusionDirty || outcome.styleDirty) {
      this._spatialTransformRevision++;
    }
    this._applyStyleMutationOutcome(outcome);
    return true;
  }

  /** Configure scene-wide GPU explode effect across mounted Nanite tiles. */
  async setExplodeEffect(
    options: NormalizedModelExplodeOptions | undefined,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): Promise<void> {
    if (this._closed) {
      return;
    }
    this._explodeOptions = options;
    this._explodeOriginEcef = originEcef;
    this._explodeUpEcef = upEcef;
    this._explodeLayerScale = Math.max(0.5, layerScale);
    this._poolSaturated = false;
    this._clearEvictedSuppression();
    this._spatialTransformRevision++;
    const outcome = await this._styles.setExplodeEffect(options);
    this._applyStyleMutationOutcome(outcome);
  }

  /**
   * Compile and activate a custom stateless FeatureTransformProgram across mounted Nanite tiles.
   * Compilation errors reject cleanly before mutating any active transform/cull state.
   */
  async setFeatureTransformProgram(
    options: NormalizedFeatureTransformProgramOptions,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): Promise<void> {
    if (this._closed) {
      return;
    }
    const pass = await this._ensureTransformPass();
    await pass.setCustomProgram(options);
    if (this._closed) {
      return;
    }
    this._customProgramActive = options.enabled;
    this._customProgramPolicy = options.boundsPolicy;
    this._customProgramModelIds = options.modelIds;
    this._explodeOriginEcef = originEcef;
    this._explodeUpEcef = upEcef;
    this._explodeLayerScale = Math.max(0.5, layerScale);
    this._poolSaturated = false;
    this._clearEvictedSuppression();
    this._spatialTransformRevision++;
    this._pendingDynamicMutation = true;
    this._forceReselect = true;
    const outcome = await this._styles.setCustomProgramState({
      enabled: options.enabled,
      modelIds: options.modelIds,
      boundsPolicy: options.boundsPolicy,
    });
    this._applyStyleMutationOutcome(outcome);
  }

  /** Update uniforms, Float64 origin anchor, boundsPolicy, or enabled flag of the active custom program. */
  async updateFeatureTransformProgram(patch: FeatureTransformProgramPatch): Promise<void> {
    if (this._closed || this._transformPass === undefined) {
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
    this._forceReselect = true;
    if (prevActive !== this._customProgramActive || prevPolicy !== this._customProgramPolicy) {
      const outcome = await this._styles.setCustomProgramState(
        this._customProgramPolicy === undefined
          ? undefined
          : {
              enabled: this._customProgramActive,
              modelIds: this._customProgramModelIds,
              boundsPolicy: this._customProgramPolicy,
            }
      );
      this._applyStyleMutationOutcome(outcome);
    }
  }

  /** Read-only mounted tile metadata for on-demand Resource Worker primitive fracturing. */
  getFractureTileContext(modelId: number):
    | {
        readonly tileUrl: string;
        readonly catalog: NativePreparedBlock | undefined;
        readonly featureDescriptor: FeatureDescriptor | undefined;
        readonly components: readonly TileComponent[];
      }
    | undefined {
    for (const tile of this._tiles) {
      if (!tile.destroyed && tile.modelId === modelId) {
        return {
          tileUrl: tile.request.url,
          catalog: tile.catalog,
          featureDescriptor: tile.featureDescriptor,
          components: tile.components,
        };
      }
    }
    return undefined;
  }

  /** Clear the active custom FeatureTransformProgram and restore explode / manual / identity state. */
  async clearFeatureTransformProgram(): Promise<void> {
    if (this._closed) {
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
    this._forceReselect = true;
    const outcome = await this._styles.setCustomProgramState(undefined);
    this._applyStyleMutationOutcome(outcome);
  }

  /** Return live runtime diagnostics for the currently active Nanite FeatureTransformProgram, if any. */
  inspectFeatureTransformProgram(programId: number): FeatureTransformProgramRuntimeSnapshot | null {
    if (this._closed || this._transformPass === undefined) {
      return null;
    }
    return this._transformPass.inspectCustomProgram(programId);
  }

  /** Bind an external GPU shatter spawn queue buffer into NaniteFeatureTransformPass. */
  setShatterSpawnBuffer(buffer: GPUBuffer | undefined): void {
    this._shatterSpawnBuffer = buffer;
    this._transformPass?.setShatterSpawnBuffer(buffer);
  }

  /** Expose active stateful FeatureTransformProgram uniform buffer & stepping state for GpuShatterPass. */
  getStatefulSimulationFrame(): ReturnType<NaniteFeatureTransformPass['getStatefulSimulationFrame']> {
    if (this._closed || this._transformPass === undefined) {
      return undefined;
    }
    return this._transformPass.getStatefulSimulationFrame();
  }

  /** Update shared explode origin/up/scale when models load or unload while transforms are active. */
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

  private async _ensureTransformPass(): Promise<NaniteFeatureTransformPass> {
    if (this._transformPass !== undefined) {
      return this._transformPass;
    }
    this._transformPassPromise ??= NaniteFeatureTransformPass.create(this._backend).then((pass) => {
      if (this._closed) {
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

  /**
   * Local feature destruction only masks individual torn parts (the intact 528m building does not move),
   * while newly spawned dynamic shards carry their own per-pixel motion/depth-sign TAA tags.
   * Refresh opaque HZB/cluster selection when opaque occluders are opened without setting
   * `_pendingDynamicMutation`, so intact static curtain-wall glass retains full stationary TAA.
   */
  private _applyDestructionMaskOutcome(outcome: StyleMutationOutcome): void {
    if (outcome.occlusionDirty) {
      this._hasHzbHistory = false;
      this._cull.invalidateCommittedHistory();
      this._forceReselect = true;
      this.clusterOcclusionRevision++;
      this._feedback.markDirty();
    } else if (outcome.outlineDirty) {
      this._forceReselect = true;
      this.clusterOcclusionRevision++;
    } else if (outcome.reselectOnly) {
      this._forceReselect = true;
    }
  }

  private _applyStyleMutationOutcome(outcome: StyleMutationOutcome): void {
    if (outcome.occlusionDirty) {
      this._hasHzbHistory = false;
      this._cull.invalidateCommittedHistory();
      this._forceReselect = true;
      this._pendingDynamicMutation = true;
      this.clusterOcclusionRevision++;
      this._feedback.markDirty();
    } else if (outcome.outlineDirty || (outcome.styleDirty && !outcome.glassOnlyDestruction)) {
      this._pendingDynamicMutation = true;
      if (outcome.outlineDirty) {
        this._forceReselect = true;
        this.clusterOcclusionRevision++;
      }
    } else if (outcome.reselectOnly) {
      this._forceReselect = true;
    }
  }

  get totalBins(): number {
    return Math.min(this._cull.maxBins, this._pool.banks.length * NANITE_BINS_PER_BANK);
  }

  get poolOccupancyRatio(): number {
    return this._pool.occupancyRatio;
  }

  prepareGlass(): Promise<void> {
    return this._raster.prepareGlass();
  }

  setColorScale(scale: number): void {
    this._colorScale = scale;
  }

  get diagnostics() {
    let fineResources = 0;
    let errors = 0;
    let firstError: string | undefined;
    for (const entry of this._activeFineEntries) {
      if (entry.resource !== undefined) {
        fineResources++;
      }
    }
    for (const tile of this._tiles) {
      for (const entry of tile.fineEntries) {
        if (entry.error !== undefined) {
          errors++;
          firstError ??= String(entry.error);
        }
      }
    }
    let queuedDetailPages = 0;
    for (const set of this._queuedDetailPages.values()) {
      queuedDetailPages += set.size;
    }
    return {
      pool: this._pool.diagnostics,
      scene: this._scene.diagnostics,
      visibleCapacity: this._cull.maxVisibleClusters,
      feedbackSnapshots: this._feedback.snapshots,
      fineResources,
      queuedDetailPages,
      readingDetailBatches: this._activeDetailReads.size,
      readyDetailPages: this._readyDetailPages.length,
      cpuFallbackComponents: 0,
      errors,
      ...(firstError === undefined ? {} : { firstError }),
    };
  }

  async mountTile(options: UnifiedMountTileOptions): Promise<ResidentTile> {
    if (this._closed) {
      throw new Error('NaniteUnifiedRuntime is destroyed.');
    }
    const {
      modelId,
      featureDescriptor,
      prepared,
      request,
      catalog,
      components,
      detailCandidates,
      pickResolve,
      loader,
      signal,
      prepareIndexedGlass,
    } = options;
    signal.throwIfAborted();

    const bootResources: NaniteResourceHandle[] = [];
    const bootPages: ResidentPageHandle[] = [];
    const bootPageByGeom = new Map<number, ResidentPageHandle>();
    const bootInstances: {
      readonly component: number;
      readonly geometry: number;
      readonly modelMatrix: Matrix4;
      readonly handle: NaniteInstanceHandle;
      readonly blend: boolean;
      readonly alpha: number;
      fineEntry?: UnifiedFineEntry | undefined;
    }[] = [];
    const indexedGlass: NativeRootPrimitive[] = [];
    const glassBuffers: GPUBuffer[] = [];

    const cleanupLocal = () => {
      for (const item of bootInstances) {
        this._instanceMeta.delete(item.handle.instanceId);
        this._scene.removeInstance(item.handle);
        if (item.blend) {
          this._visibleGlassCount--;
        }
      }
      for (const handle of bootPages) {
        this._clearPickSlots(handle.clusterSlots);
        this._pool.releasePage(handle, true);
      }
      for (const res of bootResources) {
        this._scene.unregisterResource(res);
      }
      for (const prim of indexedGlass) {
        prim.destroy();
      }
      for (const buf of glassBuffers) {
        this._backend.releaseBufferResource(buf);
      }
    };

    try {
      const uniqueNativeGeoms: number[] = [];
      const uniqueGlassGeoms: number[] = [];
      const seenGeom = new Set<number>();
      for (const comp of components) {
        if (seenGeom.has(comp.geometry)) {
          continue;
        }
        seenGeom.add(comp.geometry);
        const geom = prepared.geometries[comp.geometry]!;
        if (geom.kind === 'native') {
          uniqueNativeGeoms.push(comp.geometry);
        } else {
          uniqueGlassGeoms.push(comp.geometry);
        }
      }

      const geomResource = new Map<number, NaniteResourceHandle>();
      const bootOwner: NanitePoolPageOwner = { onPageEvicted() {} };

      const align = this._backend.device.limits.minStorageBufferOffsetAlignment;
      const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

      interface PendingBootGeom {
        readonly geomIndex: number;
        readonly data: NativeGeometryData;
        readonly boxes: Float32Array<ArrayBuffer>;
        readonly directory: NativeLodDirectory<Uint32Array>;
        readonly paddedSize: number;
      }

      const pendingBoots: PendingBootGeom[] = [];
      for (const geomIndex of uniqueNativeGeoms) {
        signal.throwIfAborted();
        const geom = prepared.geometries[geomIndex]!;
        if (geom.kind !== 'native') {
          continue;
        }
        const boxes = computeQuantizedClusterBoxes(geom.data);
        const directory = buildBootstrapRootDirectory(geom.data, `${request.url}#boot${geomIndex}`, boxes);
        if (directory === undefined) {
          continue;
        }
        pendingBoots.push({
          geomIndex,
          data: geom.data,
          boxes,
          directory,
          paddedSize: Math.max(4, Math.ceil(geom.data.source.byteLength / 4) * 4),
        });
      }

      let cursor = 0;
      while (cursor < pendingBoots.length) {
        signal.throwIfAborted();
        const batch: PendingBootGeom[] = [];
        let batchBytes = 0;
        const firstEncoded = pendingBoots[cursor]!.data.encoding !== undefined;
        while (cursor < pendingBoots.length && batch.length < MAX_ROOT_BATCH_PAGES) {
          const item = pendingBoots[cursor]!;
          if ((item.data.encoding !== undefined) !== firstEncoded) {
            break;
          }
          const alignedStep = alignBytes(item.paddedSize);
          if (batch.length > 0 && batchBytes + alignedStep > MAX_DETAIL_BATCH_BYTES) {
            break;
          }
          batch.push(item);
          batchBytes += alignedStep;
          cursor++;
        }

        const reservedList: ReservedPage[] = [];
        let decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>> | undefined;
        let stagingBacking: ManagedBufferBacking | undefined;
        let accepted = false;
        let tx: NaniteBatchInstallTransaction | undefined;

        try {
          let sourceBuffer: GPUBuffer;
          const ranges: { offset: number; size: number }[] = [];

          if (firstEncoded) {
            const decoder = await this._getDecoder();
            signal.throwIfAborted();
            decodedBatch = await decoder.decodeBlocks(
              batch.map((item) => _meshoptInputs(item.data)),
              signal
            );
            sourceBuffer = decodedBatch.buffer;
            for (const r of decodedBatch.ranges) {
              ranges.push(r);
            }
          } else {
            let offset = 0;
            for (const item of batch) {
              const aligned = alignBytes(offset);
              ranges.push({ offset: aligned, size: item.paddedSize });
              offset = aligned + item.paddedSize;
            }
            const staged = this._stageSourceBytes(offset, 'nanite unified bootstrap staging', (dst) => {
              for (let i = 0; i < batch.length; i++) {
                dst.set(new Uint8Array(batch[i]!.data.source), ranges[i]!.offset);
              }
            });
            if (staged === undefined) {
              throw new RangeError('Bootstrap staging rejected');
            }
            stagingBacking = staged.transient;
            sourceBuffer = staged.buffer;
          }

          for (let i = 0; i < batch.length; i++) {
            const item = batch[i]!;
            let reserved = this._pool.planAndReservePage(bootOwner, i, item.data, 0, {
              clusterBounds: item.boxes,
              cullMode: 0,
              blend: false,
            });
            if (reserved === undefined && this._evictOldestOutsideEntry()) {
              reserved = this._pool.planAndReservePage(bootOwner, i, item.data, 0, {
                clusterBounds: item.boxes,
                cullMode: 0,
                blend: false,
              });
            }
            if (reserved === undefined) {
              throw new RangeError('Unified Nanite page pool exhausted during bootstrap installation.');
            }
            reservedList.push(reserved);
          }

          const installItems: NaniteBatchInstallItem[] = [];
          for (let i = 0; i < batch.length; i++) {
            installItems.push({
              reserved: reservedList[i]!,
              sourceBinding: { buffer: sourceBuffer, offset: ranges[i]!.offset, size: ranges[i]!.size },
              rawParameters: batch[i]!.data.parameters,
            });
          }
          const encoder = this._backend.createTextureWorkEncoder();
          tx = this._pool.encodeInstallBatch(encoder, installItems);
          this._backend.submitTextureWork(encoder);
          accepted = true;
        } finally {
          const handles = tx !== undefined ? tx.settle(accepted) : [];
          for (const handle of handles) {
            if (handle !== undefined) {
              const item = batch[handle.pageKey]!;
              bootPages.push(handle);
              const res = this._scene.registerResource(item.directory);
              bootResources.push(res);
              this._scene.setPageResidency(res, 0, handle.clusterSlots);
              this._recordPickSlots(0, handle.clusterSlots);
              bootPageByGeom.set(item.geomIndex, handle);
              geomResource.set(item.geomIndex, res);
            }
          }
          if (tx === undefined) {
            for (const reserved of reservedList) {
              this._pool.releaseReservation(reserved);
            }
          }
          decodedBatch?.release();
          if (stagingBacking !== undefined) {
            this._backend.buffers!.releaseBacking(stagingBacking);
          }
        }
      }

      const rawMeshes = new Map<
        number,
        { readonly positions: GPUBuffer; readonly indices: GPUBuffer; readonly indexCount: number }
      >();
      for (const geomIndex of uniqueGlassGeoms) {
        const geom = prepared.geometries[geomIndex]!;
        if (geom.kind !== 'glass') {
          continue;
        }
        const pos = this._uploadRawBuffer(
          geom.positions,
          GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
          glassBuffers
        );
        const idx = this._uploadRawBuffer(
          geom.indices,
          GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE,
          glassBuffers
        );
        rawMeshes.set(geomIndex, { positions: pos, indices: idx, indexCount: geom.indices.byteLength / 4 });
      }

      const byRow = new Map<number, MzttDetailCandidate[]>();
      for (const candidate of detailCandidates) {
        let list = byRow.get(candidate.row);
        if (list === undefined) {
          list = [];
          byRow.set(candidate.row, list);
        }
        list.push(candidate);
      }
      const compToDetail = new Map<number, MzttDetailCandidate>();
      for (const c of detailCandidates) {
        compToDetail.set(c.index, c);
      }

      const fineByRow = new Map<number, UnifiedFineEntry>();
      const fineEntries: UnifiedFineEntry[] = [];
      const fineEntriesByGeom = new Map<number, UnifiedFineEntry[]>();
      const mounted: MountedTile = {
        modelId,
        request,
        catalog,
        featureDescriptor,
        components,
        pickResolve,
        loader,
        bootResources,
        bootResByGeom: geomResource,
        bootPages,
        bootPageByGeom,
        bootInstances,
        fineEntries,
        fineByRow,
        fineEntriesByGeom,
        openGroups: new Map(),
        lastFineGroupMs: undefined,
        visible: true,
        destroyed: false,
        transformActive: false,
      };

      const ensureFineEntry = (row: number, geometry: number): UnifiedFineEntry => {
        let existing = fineByRow.get(row);
        if (existing === undefined) {
          existing = {
            tile: mounted,
            row,
            geometry,
            placements: [],
            pageOwner: {
              onPageEvicted: (pageIndex) => this._handleDetailPageEvicted(existing!, pageIndex),
            },
            score: 0,
            openPriority: 0,
            singleOpen: false,
            pages: [],
            wantedMask: new Uint32Array(2),
            usedMask: new Uint32Array(2),
            pagePriority: new Uint32Array(0),
            queuedPages: new Set(),
            inflightPages: new Set(),
            evictedUntilMs: new Map(),
            retired: false,
          };
          fineByRow.set(row, existing);
          fineEntries.push(existing);
          let geomList = fineEntriesByGeom.get(geometry);
          if (geomList === undefined) {
            geomList = [];
            fineEntriesByGeom.set(geometry, geomList);
          }
          geomList.push(existing);
        }
        return existing;
      };

      for (let compIdx = 0; compIdx < components.length; compIdx++) {
        signal.throwIfAborted();
        const comp = components[compIdx]!;
        const geom = prepared.geometries[comp.geometry]!;
        if (geom.kind === 'glass') {
          this._placementPages ??= this._backend.createUniformPageSet({
            blockSize: 48,
            pageSlots: 256,
            uploadMode: 'span',
            label: 'MZTT unified indexed glass placements',
          });
          const program = comp.blend
            ? (this._glassProgram ??= await StaticModelProgram.create(
                this._backend,
                true,
                this._viewUniforms.layout
              ))
            : (this._surfaceProgram ??= await StaticModelProgram.create(
                this._backend,
                false,
                this._viewUniforms.layout
              ));
          const prim = await NativeRootPrimitive.create(
            this._backend,
            rawMeshes.get(comp.geometry)!,
            comp.matrix,
            comp.color,
            comp.doubleSided,
            comp.blend,
            this._placementPages,
            this._viewUniforms,
            program
          );
          indexedGlass.push(prim);
          if (prepareIndexedGlass !== undefined) {
            await prepareIndexedGlass(prim, signal);
          }
          continue;
        }

        const res = geomResource.get(comp.geometry);
        if (res === undefined) {
          continue;
        }
        const det = Matrix3.determinant(Matrix4.getMatrix3(comp.matrix, this._tmpMat3));
        const cullMode: 0 | 1 | 2 = comp.doubleSided ? 2 : det < 0 ? 1 : 0;
        const color: readonly [number, number, number, number] = [
          comp.color[0] ?? 1,
          comp.color[1] ?? 1,
          comp.color[2] ?? 1,
          comp.color[3] ?? 1,
        ];
        const inst = this._scene.addInstance(res, {
          modelMatrix: comp.matrix,
          color,
          cullMode,
          blend: comp.blend,
          visible: true,
        });
        if (comp.blend) {
          this._visibleGlassCount++;
        }
        this._instanceMeta.set(inst.instanceId, { component: compIdx, resolve: pickResolve });

        const detailCand = compToDetail.get(compIdx);
        let fineEntry: UnifiedFineEntry | undefined;
        if (detailCand !== undefined && catalog !== undefined) {
          fineEntry = ensureFineEntry(detailCand.row, comp.geometry);
          fineEntry.placements.push({
            component: compIdx,
            bootInst: inst,
            modelMatrix: comp.matrix,
            color,
            cullMode,
            blend: comp.blend,
            bounds: detailCand.bounds,
            error: detailCand.error,
          });
        }
        bootInstances.push({
          component: compIdx,
          geometry: comp.geometry,
          modelMatrix: comp.matrix,
          handle: inst,
          blend: comp.blend,
          alpha: color[3],
          fineEntry,
        });
      }

      signal.throwIfAborted();
      this._tiles.add(mounted);
      if (modelId !== undefined) {
        this._styles.registerTile({
          modelId,
          featureDescriptor,
          components: bootInstances.map((item) => ({
            component: item.component,
            geometry: item.geometry,
            modelMatrix: item.modelMatrix,
            baseBlend: item.blend,
            baseAlpha: item.alpha,
            getActiveInstance: () =>
              item.fineEntry?.placements.find((p) => p.bootInst === item.handle)?.fineInst ?? item.handle,
            getLocalBoundRadius: () => {
              const fineInst = item.fineEntry?.placements.find((p) => p.bootInst === item.handle)?.fineInst;
              const bootR = this._scene.getResourceLocalMaxRadius(item.handle.resource);
              const fineR =
                fineInst !== undefined ? this._scene.getResourceLocalMaxRadius(fineInst.resource) : 0;
              return Math.max(bootR, fineR);
            },
          })),
          isVisible: () => mounted.visible,
          onPrecomputedBoundsReady: (bounds: DecodedFeatureBounds) => {
            if (this._closed || mounted.destroyed) {
              return;
            }
            this._applyPrecomputedBoundsToTile(mounted, bounds);
          },
          onTransformActivationChanged: (active: boolean, bounds: DecodedFeatureBounds | undefined) => {
            if (this._closed || mounted.destroyed) {
              return;
            }
            mounted.transformActive = active;
            if (active) {
              if (bounds !== undefined && mounted.refitByGeom === undefined && bounds.hasNodeRefit) {
                this._applyPrecomputedBoundsToTile(mounted, bounds);
              }
              this._syncTileRefitRegistration(mounted, true);
            } else {
              this._syncTileRefitRegistration(mounted, false);
            }
          },
          getResidentPagesForGeometry: (geom: number) => {
            const pages: StyleResidentPageInfo[] = [];
            const geomFineEntries = mounted.fineEntriesByGeom.get(geom);
            // Optimization 3: skip hidden boot page once all placements of this geometry have switched to fine instances.
            let anyBootPlacementActive = false;
            if (geomFineEntries === undefined || geomFineEntries.length === 0) {
              anyBootPlacementActive = true;
            } else {
              for (let f = 0; f < geomFineEntries.length && !anyBootPlacementActive; f++) {
                const fe = geomFineEntries[f]!;
                if (fe.retired || fe.resource === undefined) {
                  anyBootPlacementActive = true;
                  break;
                }
                for (let p = 0; p < fe.placements.length; p++) {
                  if (fe.placements[p]!.fineInst === undefined) {
                    anyBootPlacementActive = true;
                    break;
                  }
                }
              }
            }
            const boot = anyBootPlacementActive ? mounted.bootPageByGeom.get(geom) : undefined;
            if (boot !== undefined) {
              pages.push({
                isFine: false,
                geometry: geom,
                pageIndex: 0,
                clusterSlots: boot.clusterSlots,
                handle: boot,
              });
            }
            if (geomFineEntries !== undefined) {
              for (let f = 0; f < geomFineEntries.length; f++) {
                const fe = geomFineEntries[f]!;
                if (fe.retired) {
                  continue;
                }
                for (let p = 0; p < fe.pages.length; p++) {
                  const resPage = fe.pages[p];
                  if (resPage !== undefined) {
                    pages.push({
                      isFine: true,
                      geometry: geom,
                      pageIndex: p,
                      clusterSlots: resPage.handle.clusterSlots,
                      handle: resPage.handle,
                    });
                  }
                }
              }
            }
            return pages;
          },
        });
        if (this._explodeOptions?.enabled || this._customProgramActive) {
          void this._styles.reconcileTileExplode(modelId).then((out) => {
            if (!this._closed && !mounted.destroyed) {
              this._applyStyleMutationOutcome(out);
            }
          });
        }
      }
      this._burstUntilMs = Math.max(this._burstUntilMs, performance.now() + BURST_RECOVERY_WINDOW_MS);
      this._forceReselect = true;
      this._feedback.markDirty();

      const hasClusteredGlass = components.some(
        (c) => c.blend && prepared.geometries[c.geometry]!.kind === 'native'
      );

      return {
        unified: true,
        placements: [[]],
        glass: indexedGlass,
        clusteredGlass: hasClusteredGlass,
        setVisible: (visible: boolean) => {
          if (mounted.destroyed || mounted.visible === visible) {
            return;
          }
          mounted.visible = visible;
          for (const item of mounted.bootInstances) {
            const fineInst = item.fineEntry?.placements.find((p) => p.bootInst === item.handle)?.fineInst;
            const target = fineInst ?? item.handle;
            this._scene.setInstanceVisible(target, visible);
            if (item.blend) {
              this._visibleGlassCount += visible ? 1 : -1;
            }
          }
          if (mounted.modelId !== undefined) {
            this._styles.syncTileVisibility(mounted.modelId);
          }
          this._forceReselect = true;
          this._feedback.markDirty();
        },
        destroy: () => this._unmountTile(mounted, indexedGlass, glassBuffers),
      };
    } catch (error) {
      cleanupLocal();
      throw error;
    }
  }

  prepareFrame(camera: Camera, rasterView: FrameView): void {
    if (this._closed) {
      return;
    }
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

    const spatialTransformChanged = this._lastFineSelectionSpatialRev !== this._spatialTransformRevision;
    if (baseViewChanged || spatialTransformChanged) {
      const volume = camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
      if (baseViewChanged) {
        const dx = base.positionWC.x - this._camPos.x;
        const dy = base.positionWC.y - this._camPos.y;
        const dz = base.positionWC.z - this._camPos.z;
        const dot =
          camera.directionWC.x * this._camForward.x +
          camera.directionWC.y * this._camForward.y +
          camera.directionWC.z * this._camForward.z;
        if (this._lastBaseViewRev === -1 || dx * dx + dy * dy + dz * dz > 10_000 || dot < 0.85) {
          this._burstUntilMs = Math.max(this._burstUntilMs, performance.now() + BURST_RECOVERY_WINDOW_MS);
        }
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

        let significantViewJump = !this._evictResetCamValid;
        if (!significantViewJump) {
          const ex = base.positionWC.x - this._evictResetCamPos.x;
          const ey = base.positionWC.y - this._evictResetCamPos.y;
          const ez = base.positionWC.z - this._evictResetCamPos.z;
          const edot =
            camera.directionWC.x * this._evictResetCamForward.x +
            camera.directionWC.y * this._evictResetCamForward.y +
            camera.directionWC.z * this._evictResetCamForward.z;
          significantViewJump =
            ex * ex + ey * ey + ez * ez > EVICTED_RESET_MOVE_DIST_SQ || edot < EVICTED_RESET_FORWARD_DOT;
        }
        if (significantViewJump) {
          this._evictResetCamPos.x = base.positionWC.x;
          this._evictResetCamPos.y = base.positionWC.y;
          this._evictResetCamPos.z = base.positionWC.z;
          this._evictResetCamForward.x = camera.directionWC.x;
          this._evictResetCamForward.y = camera.directionWC.y;
          this._evictResetCamForward.z = camera.directionWC.z;
          this._evictResetCamValid = true;
          this._poolSaturated = false;
          this._clearEvictedSuppression();
        }
      }
      this._lastFineSelectionSpatialRev = this._spatialTransformRevision;
      this._updateFineSelection(camera, base, volume, height);
    } else if (this._recentlyOutside.size > this._maxOutsideEntries()) {
      // Defer bounded off-screen expiry sweeps until camera motion so settled frames stay locked.
      this._sweepOutsideEntries(performance.now());
    }

    const now = performance.now();
    for (const tile of this._tiles) {
      if (tile.visible && !tile.destroyed) {
        this._startNextFineOpen(tile);
      }
    }
    this._pool.reclaimIdleTailBanks(now);
  }

  encode(encoder: GPUCommandEncoder): void {
    if (this._closed || this._baseView === undefined || this._rasterView === undefined) {
      return;
    }
    this._encodeFrameDetailInstall(encoder);
    const base = this._baseView;
    const height = this._backend.height;
    this._scene.updateCurrentViewTransform(this._rasterView.relativeViewProjection);
    this._flushTx = this._scene.flush(encoder);
    this._stylePool.flush(encoder);
    this._dynamicTransformMotion = this._pendingDynamicMutation;
    this._pendingDynamicMutation = false;
    if (this._transformPass !== undefined && this._transformPass.activeTileCount > 0) {
      const transformsChanged = this._transformPass.encode(
        encoder,
        this._stylePool,
        this._pool,
        this._explodeOptions,
        this._explodeOriginEcef,
        this._explodeUpEcef,
        this._explodeLayerScale,
        this._scene,
        performance.now()
      );
      if (transformsChanged) {
        this._dynamicTransformMotion = true;
        this._spatialTransformRevision++;
        this._forceReselect = true;
      }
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
    const explodeCull = this._getExplodeCullParams();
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
      this._spatialTransformRevision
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
    const explodeCull = this._getExplodeCullParams();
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
    const pageSnap = this._slotPageIndex.slice();
    const localSnap = this._slotLocalCluster.slice();
    const instSnap = new Map(this._instanceMeta);
    const resolveHit = (instanceId: number, clusterSlot: number, packedTriVert: number) => {
      const meta = instSnap.get(instanceId);
      const page = pageSnap[clusterSlot] ?? -1;
      if (meta === undefined || page < 0) {
        throw new Error('Pick hit does not belong to live unified Nanite geometry.');
      }
      return meta.resolve({
        component: meta.component,
        page,
        cluster: localSnap[clusterSlot]!,
        triangle: packedTriVert & 0xffff,
        vertex: packedTriVert >>> 16,
      });
    };
    if (this._vis.encodePick(pick, resolveHit)) {
      if (this.hasGlass) {
        this._raster.encodePick(pick, resolveHit, 2);
      }
      return;
    }
    this._raster.encodePick(pick, resolveHit);
  }

  requestDrawStatistics(): void {
    if (this._closed || this._drawStatsMapping !== undefined) {
      return;
    }
    if (this._drawStatsBacking === undefined) {
      const res = this._backend.buffers!.tryCreateBacking({
        label: 'nanite unified draw stats readback',
        size: 64,
        usage: 1 /* MAP_READ */ | 8 /* COPY_DST */,
      });
      if ('reason' in res) {
        throw new RangeError(`Unified draw stats backing rejected: ${res.reason}`, { cause: res });
      }
      this._drawStatsBacking = res;
    }
    this._drawStatsRequested = true;
  }

  encodeDrawStatistics(encoder: GPUCommandEncoder): void {
    if (
      !this._drawStatsRequested ||
      this._drawStatsBacking === undefined ||
      this._drawStatsMapping !== undefined
    ) {
      return;
    }
    encoder.copyBufferToBuffer(
      this._cull.hzbStateBuffer,
      0,
      this._drawStatsBacking.resource.resource!,
      0,
      64
    );
    this._drawStatsEncoded = true;
    this._drawStatsRequested = false;
  }

  settle(submitted: boolean): void {
    this._settleFrameDetailInstall(submitted);
    this._flushTx?.settle(submitted);
    this._flushTx = undefined;
    this._stylePool.settle(submitted);
    this._transformPass?.settle(submitted);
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
        this._hzbTransformRevision = this._spatialTransformRevision;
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
      if (this._drawStatsEncoded && this._drawStatsBacking !== undefined) {
        this._drawStatsEncoded = false;
        const backing = this._drawStatsBacking;
        const buffer = backing.resource.resource!;
        const frameSerial = this._backend.frameSubmissionSerial;
        this._drawStatsMapping = buffer
          .mapAsync(1)
          .then(
            () => {
              try {
                if (!this._closed) {
                  const w = new Uint32Array(buffer.getMappedRange(0, 64));
                  this.drawSample = {
                    frameSerial,
                    opaqueCandidateClusters: w[0]! + w[1]!,
                    opaqueCandidateTriangles: w[8]!,
                    opaqueDrawnClusters: w[0]! + w[3]!,
                    opaqueDrawnTriangles: w[9]! + w[10]!,
                    glassCandidateClusters: w[2]!,
                    glassCandidateTriangles: w[11]!,
                    glassDrawnClusters: w[4]!,
                    glassDrawnTriangles: w[12]!,
                  };
                }
              } finally {
                buffer.unmap();
              }
            },
            () => {}
          )
          .finally(() => {
            this._drawStatsMapping = undefined;
            if (this._drawStatsDeferredRelease) {
              this._drawStatsDeferredRelease = false;
              this._backend.buffers!.releaseBacking(backing);
            }
          });
      }
      this._detailInstallsThisFrame = 0;
      this._detailInstallMsThisFrame = 0;
      this._detailInstallBytesThisFrame = 0;
      if (
        this._decodedDetailReady === undefined &&
        this._readyDetailPages.length > 0 &&
        !this._detailDrainScheduled
      ) {
        this._scheduleDetailDrain();
      }
    } else {
      if (this._cutRebuiltThisFrame) {
        this._forceReselect = true;
      }
      this._feedback.cancelEncoded();
      if (this._drawStatsEncoded) {
        this._drawStatsEncoded = false;
        this._drawStatsRequested = true;
      }
    }
    this._hzbBuiltThisFrame = false;
  }

  async destroy(): Promise<void> {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._settleFrameDetailInstall(false);
    if (this._decodedDetailReady !== undefined) {
      this._decodedDetailReady.decodedBatch.release();
      this._decodedDetailReady = undefined;
    }
    for (const op of this._activeDetailReads) {
      op.cancel();
    }
    this._queuedDetailPages.clear();
    this._readyDetailPages.length = 0;
    for (const tile of Array.from(this._tiles)) {
      await this._unmountTile(tile, [], []);
    }
    await this._detailDrainPromise;
    await this._feedback.whenIdle();
    await this._drawStatsMapping;
    if (this._decoderPromise !== undefined) {
      await this._decoderPromise.catch(() => undefined);
    }
    if (this._decoder !== undefined) {
      await this._decoder.destroy();
    }
    if (this._drawStatsBacking !== undefined) {
      if (this._drawStatsMapping === undefined) {
        this._backend.buffers!.releaseBacking(this._drawStatsBacking);
      } else {
        this._drawStatsDeferredRelease = true;
      }
      this._drawStatsBacking = undefined;
    }
    if (this._transformPassPromise !== undefined) {
      await this._transformPassPromise.catch(() => undefined);
    }
    this._transformPass?.destroy();
    this._transformPass = undefined;
    this._vis.destroy();
    this._raster.destroy();
    this._cull.destroy();
    this._hzb.destroy();
    this._feedback.destroy();
    this._stylePool.destroy();
    this._scene.destroy();
    for (let i = 0; i < this._sourceStagingRing.length; i++) {
      const slot = this._sourceStagingRing[i];
      if (slot !== undefined) {
        this._backend.buffers!.releaseBacking(slot.backing);
        this._sourceStagingRing[i] = undefined;
      }
    }
    this._pool.destroy();
    this._surfaceProgram?.destroy();
    this._glassProgram?.destroy();
    if (this._placementPages !== undefined) {
      this._backend.releaseUniformPageSet(this._placementPages);
    }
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

  private async _unmountTile(
    tile: MountedTile,
    indexedGlass: readonly NativeRootPrimitive[],
    glassBuffers: readonly GPUBuffer[]
  ): Promise<void> {
    tile.destroyed = true;
    this._tiles.delete(tile);
    if (tile.modelId !== undefined) {
      this._styles.unregisterTile(tile.modelId);
    }
    for (const controller of tile.openGroups.keys()) {
      controller.abort();
    }
    for (const entry of tile.fineEntries) {
      entry.opening?.abort();
    }
    await Promise.allSettled([...tile.openGroups.values()]);

    const keysToClose: string[] = [];
    for (const entry of tile.fineEntries) {
      if (entry.key !== undefined && entry.resource !== undefined) {
        keysToClose.push(entry.key);
      }
      this._releaseFineGpu(entry, false);
    }
    for (const item of tile.bootInstances) {
      this._instanceMeta.delete(item.handle.instanceId);
      this._scene.removeInstance(item.handle);
      if (item.blend && tile.visible) {
        this._visibleGlassCount--;
      }
    }
    for (const handle of tile.bootPages) {
      this._clearPickSlots(handle.clusterSlots);
      this._pool.releasePage(handle, true);
    }
    for (const res of tile.bootResources) {
      this._scene.unregisterResource(res);
    }
    for (const prim of indexedGlass) {
      prim.destroy();
    }
    for (const buf of glassBuffers) {
      this._backend.releaseBufferResource(buf);
    }
    if (keysToClose.length > 0 && this._resources.active) {
      await this._resources.requestNativeStream({ action: 'closeMany', keys: keysToClose }).promise;
    }
    if (tile.visible) {
      this._forceReselect = true;
      this._feedback.markDirty();
    }
  }

  private _getExplodeCullParams(): NaniteExplodeCullParams {
    const opt = this._explodeOptions;
    const enabled = opt !== undefined && opt.enabled && opt.progress > 1e-5;
    const s = this._explodeCullScratch;
    s.enabled = enabled;
    s.mode = enabled ? (opt.mode === 'layered' ? 1 : opt.mode === 'spiral' ? 2 : 0) : 0;
    s.progress = enabled ? opt.progress : 0;
    s.radius = enabled ? opt.radius : 0;
    s.spin = enabled ? opt.spin : 0;
    s.scale = enabled ? opt.scale : 1;
    s.originEcef = this._explodeOriginEcef;
    s.upEcef = this._explodeUpEcef;
    s.layerHeightScale = this._explodeLayerScale;
    s.manualExpandMeters = this._styles.maxManualBoundExpandMeters;
    s.dynNodeBoundsPrevSame =
      !this._dynamicTransformMotion &&
      this._hasHzbHistory &&
      this._hzbTransformRevision === this._spatialTransformRevision &&
      this._hzbResidencyRevision === this._scene.residencyRevision &&
      this._hzbActiveInstanceRevision === this._scene.activeInstanceRevision;
    s.customUnboundedFallback =
      this._customProgramActive &&
      (this._customProgramPolicy === undefined ||
        this._customProgramPolicy.mode === 'refit' ||
        this._customProgramPolicy.mode === 'unbounded');
    return s;
  }

  private _updateFineSelection(camera: Camera, base: FrameView, volume: CullingVolume, height: number): void {
    const now = performance.now();
    const pixels = height * Math.abs(base.projection[5]!) * 0.5;
    const explodeOpt = this._explodeOptions;
    const explodeOn = explodeOpt !== undefined && explodeOpt.enabled && explodeOpt.progress > 1e-5;
    const manualPad = this._styles.maxManualBoundExpandMeters;
    const customActive = this._customProgramActive;
    const customPolicy = this._customProgramPolicy;
    const customIds = this._customProgramModelIds;
    const frustumSphere = this._explodedFineSphere;
    const lodSphere = this._explodedLodSphere;
    for (const tile of this._tiles) {
      if (tile.destroyed || tile.catalog === undefined) {
        continue;
      }
      const tileCustom =
        customActive &&
        (customIds === undefined || (tile.modelId !== undefined && customIds.includes(tile.modelId)));
      const tileCustomUnbounded =
        tileCustom &&
        (customPolicy === undefined || customPolicy.mode === 'refit' || customPolicy.mode === 'unbounded');
      const tileCustomBoundedMeters =
        tileCustom && customPolicy?.mode === 'bounded' ? customPolicy.maxDisplacementMeters : 0;
      const tileExplodes =
        !tileCustom &&
        explodeOn &&
        (explodeOpt.modelIds === undefined ||
          (tile.modelId !== undefined && explodeOpt.modelIds.includes(tile.modelId)));
      const effectivePad = Math.max(manualPad, tileCustomBoundedMeters);
      for (const entry of tile.fineEntries) {
        let best = 0;
        let bestPriority = 0;
        const camX = camera.positionWC.x;
        const camY = camera.positionWC.y;
        const camZ = camera.positionWC.z;
        const fwdX = camera.directionWC.x;
        const fwdY = camera.directionWC.y;
        const fwdZ = camera.directionWC.z;
        for (let i = 0; i < entry.placements.length; i++) {
          const p = entry.placements[i]!;
          let testBounds = p.bounds;
          let scoreBounds = p.bounds;
          if (!tileCustomUnbounded && (tileExplodes || effectivePad > 0)) {
            _computeExplodedBoundingSpheres(
              p.bounds,
              tileExplodes ? explodeOpt : undefined,
              this._explodeOriginEcef,
              this._explodeUpEcef,
              this._explodeLayerScale,
              effectivePad,
              frustumSphere,
              lodSphere
            );
            testBounds = frustumSphere;
            scoreBounds = lodSphere;
          }
          if (!tileCustomUnbounded && volume.computeVisibility(testBounds) === -1) {
            continue;
          }
          const toX = scoreBounds.center.x - camX;
          const toY = scoreBounds.center.y - camY;
          const toZ = scoreBounds.center.z - camZ;
          const distCenter = Math.hypot(toX, toY, toZ);
          const d = Math.max(0.1, distCenter - scoreBounds.radius);
          const s = (p.error * pixels) / d;
          if (s > best) {
            best = s;
          }
          if (tileCustomUnbounded && entry.resource !== undefined && best < CLOSING_PIXELS) {
            best = CLOSING_PIXELS;
          }
          const fwdProj = toX * fwdX + toY * fwdY + toZ * fwdZ;
          let dirWeight: number;
          let prioDist = d;
          if (fwdProj >= 0) {
            const cosVal = distCenter > 1e-3 ? fwdProj / distCenter : 1.0;
            dirWeight = 0.4 + 0.6 * cosVal;
          } else {
            // Components behind the camera admitted only through conservative explode bounds
            // remain eligible (never culled), but yield queue priority to forward-facing geometry.
            dirWeight = 0.08;
            prioDist = Math.max(1.0, distCenter - p.bounds.radius);
          }
          const prio = ((p.error * pixels) / prioDist) * dirWeight;
          if (prio > bestPriority) {
            bestPriority = prio;
          }
        }
        entry.score = best;
        entry.openPriority = bestPriority;
        if (best < CLOSING_PIXELS) {
          entry.opening?.abort();
          if (entry.queuedPages.size > 0) {
            entry.queuedPages.clear();
            this._queuedDetailPages.delete(entry);
          }
          if (entry.resource !== undefined) {
            if (best === 0 || this._pool.occupancyRatio < NANITE_POOL_HIGH_WATERMARK) {
              if (!this._recentlyOutside.has(entry)) {
                const exp = now + this._outsideRetentionMs();
                this._recentlyOutside.set(entry, exp);
                this._nextOutsideExpiry = Math.min(this._nextOutsideExpiry, exp);
              }
            } else {
              this._retireFineEntry(entry);
            }
          }
        } else {
          this._recentlyOutside.delete(entry);
        }
      }
      this._selectNextFineEntry(tile);
    }
    this._sweepOutsideEntries(now);
  }

  private _outsideRetentionMs(): number {
    return this._pool.occupancyRatio < NANITE_POOL_HIGH_WATERMARK
      ? NANITE_RELAXED_TILE_RETIRE_DELAY_MS
      : OUTSIDE_RETENTION_MS;
  }

  private _maxOutsideEntries(): number {
    return this._pool.occupancyRatio < NANITE_POOL_HIGH_WATERMARK
      ? RELAXED_MAXIMUM_OUTSIDE_ENTRIES
      : MAXIMUM_OUTSIDE_ENTRIES;
  }

  private _stageSourceBytes(
    totalBytes: number,
    label: string,
    fill: (dst: Uint8Array) => void
  ): { readonly buffer: GPUBuffer; readonly transient: ManagedBufferBacking | undefined } | undefined {
    const paddedTotal = Math.max(256, Math.ceil(totalBytes / 4) * 4);
    const writeSize = Math.ceil(totalBytes / 4) * 4;
    if (
      paddedTotal <= MAX_SOURCE_STAGING_BYTES &&
      typeof this._backend.device.queue.writeBuffer === 'function'
    ) {
      const slotIdx = this._sourceStagingCursor;
      this._sourceStagingCursor = (slotIdx + 1) % SOURCE_STAGING_RING_SLOTS;
      let slot = this._sourceStagingRing[slotIdx];
      if (slot === undefined || slot.size < paddedTotal) {
        if (slot !== undefined) {
          this._backend.buffers!.releaseBacking(slot.backing);
          this._sourceStagingRing[slotIdx] = undefined;
        }
        let allocSize = INITIAL_SOURCE_STAGING_BYTES;
        while (allocSize < paddedTotal && allocSize < MAX_SOURCE_STAGING_BYTES) {
          allocSize *= 2;
        }
        allocSize = Math.min(MAX_SOURCE_STAGING_BYTES, Math.max(paddedTotal, allocSize));
        const res = this._backend.buffers!.tryCreateBacking({
          label: 'nanite unified source staging ring',
          size: allocSize,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        if (!('reason' in res)) {
          slot = { backing: res, size: allocSize };
          this._sourceStagingRing[slotIdx] = slot;
        }
      }
      if (slot !== undefined) {
        if (this._sourceUploadScratch.byteLength < paddedTotal) {
          this._sourceUploadScratch = new Uint8Array(
            Math.min(
              MAX_SOURCE_STAGING_BYTES,
              Math.max(paddedTotal, this._sourceUploadScratch.byteLength * 2)
            )
          );
        }
        fill(this._sourceUploadScratch);
        if (writeSize > totalBytes) {
          this._sourceUploadScratch.fill(0, totalBytes, writeSize);
        }
        if (writeSize > 0) {
          this._backend.device.queue.writeBuffer(
            slot.backing.resource.resource!,
            0,
            this._sourceUploadScratch,
            0,
            writeSize
          );
        }
        return { buffer: slot.backing.resource.resource!, transient: undefined };
      }
    }

    const stagingRes = this._backend.buffers!.tryCreateBacking({
      label,
      size: paddedTotal,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true,
    });
    if ('reason' in stagingRes) {
      return undefined;
    }
    const buffer = stagingRes.resource.resource!;
    try {
      const dst = new Uint8Array(buffer.getMappedRange());
      fill(dst);
    } finally {
      buffer.unmap();
    }
    return { buffer, transient: stagingRes };
  }

  private _sweepOutsideEntries(now: number): void {
    const maxOutside = this._maxOutsideEntries();
    if (now < this._nextOutsideExpiry && this._recentlyOutside.size <= maxOutside) {
      return;
    }
    this._nextOutsideExpiry = Infinity;
    for (const [entry, expires] of this._recentlyOutside) {
      if (expires > now && this._recentlyOutside.size <= maxOutside) {
        this._nextOutsideExpiry = expires;
        break;
      }
      this._retireFineEntry(entry);
    }
  }

  private _evictOldestOutsideEntry(): boolean {
    const next = this._recentlyOutside.keys().next();
    if (next.done) {
      return false;
    }
    this._retireFineEntry(next.value);
    return true;
  }

  private _selectNextFineEntry(tile: MountedTile): void {
    tile.next = undefined;
    if (tile.destroyed || this._closed || tile.catalog === undefined) {
      return;
    }
    let bestPriority = -1;
    for (let i = 0; i < tile.fineEntries.length; i++) {
      const entry = tile.fineEntries[i]!;
      if (
        entry.resource === undefined &&
        entry.error === undefined &&
        entry.opening === undefined &&
        entry.score >= OPENING_PIXELS &&
        entry.openPriority > bestPriority
      ) {
        bestPriority = entry.openPriority;
        tile.next = entry;
      }
    }
  }

  private _activeFineOpenGroups(): number {
    let total = 0;
    for (const tile of this._tiles) {
      total += tile.openGroups.size;
    }
    return total;
  }

  private _startNextFineOpen(tile: MountedTile, afterRead = false): void {
    if (
      tile.destroyed ||
      this._closed ||
      tile.catalog === undefined ||
      (tile.openGroups.size > 0 && (!afterRead || tile.openGroups.size >= 2)) ||
      tile.next === undefined
    ) {
      return;
    }
    const activeStyleThrottle = this._hadSubmittedFrame && this._styles.hasActiveFeatureTransforms;
    if (
      activeStyleThrottle &&
      (this._activeFineOpenGroups() >= MAX_ACTIVE_STYLE_FINE_OPEN_GROUPS ||
        this._readyDetailPages.length >= MAX_ACTIVE_STYLE_READY_DETAIL_BACKLOG)
    ) {
      return;
    }
    const now = performance.now();
    const rawQuota =
      tile.lastFineGroupMs !== undefined && now - tile.lastFineGroupMs <= BURST_RECOVERY_WINDOW_MS
        ? maximumMzttOpenGroup
        : INITIAL_OPEN_GROUP;
    const quota = activeStyleThrottle ? Math.min(rawQuota, MAX_ACTIVE_STYLE_FINE_OPEN_QUOTA) : rawQuota;
    tile.lastFineGroupMs = now;

    const group: { entry: UnifiedFineEntry; key: string; controller: AbortController }[] = [];
    do {
      const entry = tile.next;
      const ticket = { entry, key: crypto.randomUUID(), controller: new AbortController() };
      entry.opening = ticket.controller;
      group.push(ticket);
      this._selectNextFineEntry(tile);
    } while (
      tile.next !== undefined &&
      group.length < quota &&
      !group[0]!.entry.singleOpen &&
      !tile.next.singleOpen
    );

    const groupController = new AbortController();
    const job = this._openFineGroup(tile, group, groupController.signal)
      .catch((error: unknown) => {
        for (const ticket of group) {
          if (!ticket.controller.signal.aborted && !groupController.signal.aborted) {
            ticket.entry.error = error;
          }
        }
      })
      .finally(() => {
        for (const ticket of group) {
          delete ticket.entry.opening;
        }
        tile.openGroups.delete(groupController);
        this._selectNextFineEntry(tile);
        if (
          !tile.destroyed &&
          !this._closed &&
          tile.visible &&
          tile.next !== undefined &&
          !(this._hadSubmittedFrame && this._styles.hasActiveFeatureTransforms)
        ) {
          queueMicrotask(() => this._startNextFineOpen(tile));
        }
      });
    tile.openGroups.set(groupController, job);
  }

  private async _openFineGroup(
    tile: MountedTile,
    group: readonly { entry: UnifiedFineEntry; key: string; controller: AbortController }[],
    signal: AbortSignal
  ): Promise<void> {
    const first = group[0]!;
    const readSignal = group.length === 1 ? AbortSignal.any([signal, first.controller.signal]) : signal;
    let rows: readonly PreparedRow[];
    try {
      const release = await tile.loader.fineReads.acquire(readSignal);
      let response: NativeStreamResult;
      try {
        response = await this._resources.requestMzttFine(
          {
            tile: tile.request,
            catalog: tile.catalog!,
            row: first.entry.row,
            key: first.key,
            ...(group.length === 1
              ? {}
              : {
                  additional: group.slice(1).map((t) => ({ row: t.entry.row, key: t.key })),
                }),
          },
          readSignal,
          release
        ).promise;
      } finally {
        release();
      }
      if (
        response.kind !== 'preparedRoots' ||
        response.rows.length !== group.length ||
        response.rows.some((r, i) => r.root.key !== group[i]!.key)
      ) {
        throw new Error('Unexpected MZTT detail directory batch.');
      }
      rows = response.rows;
      if (!tile.destroyed && tile.visible) {
        this._startNextFineOpen(tile, true);
      }
    } catch (error) {
      if (this._resources.active) {
        const closeReq =
          group.length === 1
            ? ({ action: 'close', key: first.key } as const)
            : ({ action: 'closeMany', keys: group.map((t) => t.key) } as const);
        await this._resources.requestNativeStream(closeReq).promise;
      }
      for (const ticket of group) {
        if (!signal.aborted && !ticket.controller.signal.aborted) {
          if (group.length > 1) {
            ticket.entry.singleOpen = true;
          } else {
            ticket.entry.error = error;
          }
        }
      }
      return;
    }

    const align = this._backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

    const validIndices: number[] = [];
    for (let i = 0; i < group.length; i++) {
      const ticket = group[i]!;
      if (
        this._closed ||
        tile.destroyed ||
        signal.aborted ||
        ticket.controller.signal.aborted ||
        rows[i]!.root.data.encoding !== undefined
      ) {
        if (rows[i]!.root.data.encoding !== undefined && group.length > 1) {
          ticket.entry.singleOpen = true;
        }
        continue;
      }
      validIndices.push(i);
    }

    // Install aborted or rejected single-open keys cleanup, keeping single encoded root alive for direct decode.
    const firstRow = rows[0];
    const isSingleEncoded =
      group.length === 1 &&
      !this._closed &&
      !tile.destroyed &&
      !signal.aborted &&
      !first.controller.signal.aborted &&
      firstRow !== undefined &&
      firstRow.root.data.encoding !== undefined;
    const unusedKeys: string[] = [];
    for (let i = 0; i < group.length; i++) {
      if (i === 0 && isSingleEncoded) {
        continue;
      }
      if (!validIndices.includes(i)) {
        unusedKeys.push(group[i]!.key);
      }
    }
    if (unusedKeys.length > 0 && this._resources.active) {
      await this._resources.requestNativeStream({ action: 'closeMany', keys: unusedKeys }).promise;
    }

    if (validIndices.length === 0) {
      // Handle single encoded root if group.length === 1 and not aborted.
      if (group.length === 1 && !signal.aborted && !first.controller.signal.aborted && !tile.destroyed) {
        await this._installSingleFineRoot(tile, first.entry, first.key, rows[0]!, readSignal);
      }
      return;
    }

    // Install decoded root pages in <= 8 MiB batches into NanitePagePool.
    let cursor = 0;
    while (cursor < validIndices.length) {
      const sub: {
        readonly entry: UnifiedFineEntry;
        readonly key: string;
        readonly row: PreparedRow;
        readonly paddedSize: number;
      }[] = [];
      let subBytes = 0;
      while (cursor < validIndices.length) {
        const idx = validIndices[cursor]!;
        const row = rows[idx]!;
        const paddedSize = Math.max(4, Math.ceil(row.root.data.source.byteLength / 4) * 4);
        const step = alignBytes(paddedSize);
        if (sub.length > 0 && subBytes + step > MAX_DETAIL_BATCH_BYTES) {
          break;
        }
        sub.push({ entry: group[idx]!.entry, key: group[idx]!.key, row, paddedSize });
        subBytes += step;
        cursor++;
      }

      const unpinnedCleanKeys: string[] = [];
      const offsets: number[] = [];
      let off = 0;
      for (const item of sub) {
        const aligned = alignBytes(off);
        offsets.push(aligned);
        off = aligned + item.paddedSize;
      }
      const staged = this._stageSourceBytes(off, 'nanite unified fine root staging', (dst) => {
        for (let i = 0; i < sub.length; i++) {
          dst.set(new Uint8Array(sub[i]!.row.root.data.source), offsets[i]!);
        }
      });
      if (staged === undefined) {
        for (const item of sub) {
          unpinnedCleanKeys.push(item.key);
        }
        if (this._resources.active) {
          await this._resources.requestNativeStream({ action: 'closeMany', keys: unpinnedCleanKeys }).promise;
        }
        continue;
      }

      const stagingBacking = staged.transient;
      const stagingBuffer = staged.buffer;

      const installed: {
        readonly item: (typeof sub)[number];
        readonly subIdx: number;
        readonly boxes: Float32Array<ArrayBuffer>;
        readonly reserved: ReservedPage;
      }[] = [];
      let tx: NaniteBatchInstallTransaction | undefined;
      let accepted = false;
      const rootsToBind: {
        readonly item: (typeof sub)[number];
        readonly handle: ResidentPageHandle;
      }[] = [];
      try {
        for (let i = 0; i < sub.length; i++) {
          const item = sub[i]!;
          if (this._closed || tile.destroyed || item.entry.opening === undefined) {
            unpinnedCleanKeys.push(item.key);
            continue;
          }
          const boxes = computeQuantizedClusterBoxes(item.row.root.data, item.row.directory, 0);
          let reserved = this._pool.planAndReservePage(item.entry.pageOwner, 0, item.row.root.data, 0, {
            clusterBounds: boxes,
            cullMode: 0,
            blend: false,
          });
          if (reserved === undefined && this._evictOldestOutsideEntry()) {
            reserved = this._pool.planAndReservePage(item.entry.pageOwner, 0, item.row.root.data, 0, {
              clusterBounds: boxes,
              cullMode: 0,
              blend: false,
            });
          }
          if (reserved === undefined) {
            unpinnedCleanKeys.push(item.key);
            continue;
          }
          installed.push({ item, subIdx: i, boxes, reserved });
        }

        if (installed.length > 0 && !this._closed && !tile.destroyed) {
          const installItems: NaniteBatchInstallItem[] = [];
          for (let i = 0; i < installed.length; i++) {
            const rec = installed[i]!;
            installItems.push({
              reserved: rec.reserved,
              sourceBinding: {
                buffer: stagingBuffer,
                offset: offsets[rec.subIdx]!,
                size: rec.item.paddedSize,
              },
              rawParameters: rec.item.row.root.data.parameters,
            });
          }
          const encoder = this._backend.createTextureWorkEncoder();
          tx = this._pool.encodeInstallBatch(encoder, installItems);
          this._backend.submitTextureWork(encoder);
          accepted = true;
        }
      } finally {
        const handles = tx !== undefined ? tx.settle(accepted) : [];
        for (let i = 0; i < handles.length; i++) {
          const handle = handles[i];
          const { item } = installed[i]!;
          if (handle !== undefined) {
            if (this._closed || tile.destroyed || item.entry.opening?.signal.aborted) {
              this._pool.releasePage(handle, true);
              unpinnedCleanKeys.push(item.key);
            } else if (
              tile.modelId !== undefined &&
              this._styles.needsFeatureBindingForGeometry(tile.modelId, item.entry.geometry)
            ) {
              rootsToBind.push({ item, handle });
            } else {
              this._publishFineEntry(tile, item.entry, item.key, item.row, handle, false);
            }
          } else {
            unpinnedCleanKeys.push(item.key);
          }
        }
        if (tx === undefined) {
          for (const rec of installed) {
            this._pool.releaseReservation(rec.reserved);
            unpinnedCleanKeys.push(rec.item.key);
          }
        }
        if (stagingBacking !== undefined) {
          this._backend.buffers!.releaseBacking(stagingBacking);
        }
      }

      if (rootsToBind.length > 0 && tile.modelId !== undefined) {
        let boundOk = false;
        try {
          boundOk = await this._styles.bindPagesBeforePublish(
            tile.modelId,
            rootsToBind.map((r) => ({
              isFine: true,
              geometry: r.item.entry.geometry,
              pageIndex: 0,
              clusterSlots: r.handle.clusterSlots,
              handle: r.handle,
            }))
          );
        } catch {
          boundOk = false;
        }
        for (const r of rootsToBind) {
          if (
            !boundOk ||
            this._closed ||
            tile.destroyed ||
            r.item.entry.opening?.signal.aborted ||
            !this._pool.isPageAlive(r.handle)
          ) {
            this._styles.onPageEvicted(tile.modelId, true, r.item.entry.geometry, 0, r.handle);
            if (this._pool.isPageAlive(r.handle)) {
              this._pool.releasePage(r.handle, true);
            }
            unpinnedCleanKeys.push(r.item.key);
          } else {
            this._publishFineEntry(tile, r.item.entry, r.item.key, r.item.row, r.handle, true);
          }
        }
      }

      if (unpinnedCleanKeys.length > 0 && this._resources.active) {
        await this._resources.requestNativeStream({ action: 'closeMany', keys: unpinnedCleanKeys }).promise;
      }
    }
  }

  private async _installSingleFineRoot(
    tile: MountedTile,
    entry: UnifiedFineEntry,
    key: string,
    row: PreparedRow,
    signal: AbortSignal
  ): Promise<void> {
    const decoder = await this._getDecoder();
    signal.throwIfAborted();
    const decoded = await decoder.decodeChunks(_meshoptInputs(row.root.data), signal);
    let reserved: ReservedPage | undefined;
    let tx: ReturnType<NanitePagePool['encodeInstall']> | undefined;
    let accepted = false;
    let handle: ResidentPageHandle | undefined;
    try {
      const boxes = computeQuantizedClusterBoxes(row.root.data, row.directory, 0);
      reserved = this._pool.planAndReservePage(entry.pageOwner, 0, row.root.data, 0, {
        clusterBounds: boxes,
        cullMode: 0,
        blend: false,
      });
      if (reserved === undefined && this._evictOldestOutsideEntry()) {
        reserved = this._pool.planAndReservePage(entry.pageOwner, 0, row.root.data, 0, {
          clusterBounds: boxes,
          cullMode: 0,
          blend: false,
        });
      }
      if (reserved === undefined || signal.aborted || tile.destroyed || this._closed) {
        if (reserved !== undefined) {
          this._pool.releaseReservation(reserved);
          reserved = undefined;
        }
        if (this._resources.active) {
          await this._resources.requestNativeStream({ action: 'close', key }).promise;
        }
        return;
      }
      const encoder = this._backend.createTextureWorkEncoder();
      tx = this._pool.encodeInstall(
        encoder,
        reserved,
        { buffer: decoded.buffer, offset: 0, size: decoded.byteLength },
        row.root.data.parameters
      );
      this._backend.submitTextureWork(encoder);
      accepted = true;
    } finally {
      decoded.release();
      if (tx === undefined && reserved !== undefined) {
        this._pool.releaseReservation(reserved);
      }
      handle = tx?.settle(accepted);
    }
    if (handle !== undefined) {
      if (this._closed || tile.destroyed || signal.aborted) {
        this._pool.releasePage(handle, true);
        if (this._resources.active) {
          await this._resources.requestNativeStream({ action: 'close', key }).promise;
        }
        return;
      }
      let prebound = false;
      if (
        tile.modelId !== undefined &&
        this._styles.needsFeatureBindingForGeometry(tile.modelId, entry.geometry)
      ) {
        let boundOk = false;
        try {
          boundOk = await this._styles.bindPagesBeforePublish(tile.modelId, [
            {
              isFine: true,
              geometry: entry.geometry,
              pageIndex: 0,
              clusterSlots: handle.clusterSlots,
              handle,
            },
          ]);
        } catch {
          boundOk = false;
        }
        prebound = boundOk;
        if (!boundOk || this._closed || tile.destroyed || signal.aborted || !this._pool.isPageAlive(handle)) {
          this._styles.onPageEvicted(tile.modelId, true, entry.geometry, 0, handle);
          if (this._pool.isPageAlive(handle)) {
            this._pool.releasePage(handle, true);
          }
          if (this._resources.active) {
            await this._resources.requestNativeStream({ action: 'close', key }).promise.catch(() => {});
          }
          return;
        }
      }
      this._publishFineEntry(tile, entry, key, row, handle, prebound);
    }
  }

  private _publishFineEntry(
    tile: MountedTile,
    entry: UnifiedFineEntry,
    key: string,
    row: PreparedRow,
    rootHandle: ResidentPageHandle,
    featurePrebound = false
  ): void {
    const { directory, routing } = row;
    entry.retired = false;
    entry.key = key;
    entry.directory = directory;
    entry.routing = routing;
    entry.pages = new Array(directory.pages.length);
    entry.pagePriority = new Uint32Array(directory.pages.length);
    const maskWords = Math.max(2, Math.ceil(directory.pages.length / 32));
    if (entry.wantedMask.length < maskWords) {
      entry.wantedMask = new Uint32Array(maskWords);
      entry.usedMask = new Uint32Array(maskWords);
    } else {
      entry.wantedMask.fill(0);
      entry.usedMask.fill(0);
    }
    entry.queuedPages.clear();
    entry.inflightPages.clear();
    if (entry.evictedUntilMs.size > 0) {
      this._evictedSuppressionCount = Math.max(0, this._evictedSuppressionCount - entry.evictedUntilMs.size);
      entry.evictedUntilMs.clear();
    }

    const resource = this._scene.registerResource(directory);
    entry.resource = resource;
    this._applyPrecomputedBoundsToResource(tile, entry.geometry, resource, true, directory);
    this._recordPickSlots(0, rootHandle.clusterSlots);
    this._scene.setPageResidency(resource, 0, rootHandle.clusterSlots);
    entry.pages[0] = {
      handle: rootHandle,
      installedSerial: this._backend.frameSubmissionSerial + 1,
      initialPin: false,
      pinnedDeps: [],
      vertexStart: directory.pages[0]!.vertexBase,
      clusterStarts: _extractPageClusterVertexStarts(directory.pages[0]!),
    };

    for (let i = 0; i < entry.placements.length; i++) {
      const p = entry.placements[i]!;
      this._scene.setInstanceVisible(p.bootInst, false);
      const fineInst = this._scene.addInstance(resource, {
        modelMatrix: p.modelMatrix,
        color: p.color,
        cullMode: p.cullMode,
        blend: p.blend,
        visible: tile.visible,
      });
      p.fineInst = fineInst;
      this._instanceToFine.set(fineInst.instanceId, entry);
      this._instanceMeta.set(fineInst.instanceId, { component: p.component, resolve: tile.pickResolve });
      if (tile.modelId !== undefined) {
        this._styles.syncComponentInstance(tile.modelId, p.component, fineInst);
      }
    }
    if (tile.modelId !== undefined && !featurePrebound) {
      this._styles.onPageResident(tile.modelId, true, entry.geometry, 0, rootHandle.clusterSlots, rootHandle);
    }

    this._activeFineEntries.add(entry);
    this._forceReselect = true;
    this._feedback.markDirty();
  }

  private _applyPrecomputedBoundsToResource(
    tile: MountedTile,
    geometry: number,
    resource: NaniteResourceHandle,
    isFine: boolean,
    directory?: NativeLodDirectory
  ): void {
    const gh = tile.geomMaxHalfByGeom?.get(geometry);
    if (gh !== undefined) {
      this._scene.setResourceExplodeGeomHalf(resource, gh[0], gh[1], gh[2]);
    }
    if (isFine) {
      const nb = tile.nodeCentroidByGeom?.get(geometry);
      if (nb !== undefined && nb.words.length === resource.nodeCount * 4 * 3) {
        this._scene.setResourceNodeCentroidBounds(resource, nb.quantHeader, nb.words);
      }
      if (
        tile.transformActive &&
        tile.modelId !== undefined &&
        directory !== undefined &&
        this._transformPass !== undefined &&
        this._transformPass.hasTile(tile.modelId)
      ) {
        const refit = tile.refitByGeom?.get(geometry);
        const fineEntriesForGeom = tile.fineEntriesByGeom.get(geometry);
        const isSinglePlacement =
          fineEntriesForGeom !== undefined &&
          fineEntriesForGeom.length === 1 &&
          fineEntriesForGeom[0]!.placements.length <= 1;
        if (isSinglePlacement && refit !== undefined && refit.childCount === resource.nodeCount * 4) {
          const dynSlotBase = this._scene.allocateResourceDynNodeBounds(resource);
          this._scene.activateResourceDynNodeBounds(resource);
          const rootsInfo = this._scene.getResourceRootsInfo(resource);
          this._transformPass.registerTileRefitResource(tile.modelId, {
            resourceSlot: resource.resourceSlot,
            dynSlotBase,
            nodeBaseWord: this._scene.getResourceNodeBase(resource),
            leafMetaWords: refit.leafMetaWords,
            firstEdge: refit.firstEdge,
            directory,
            rootsWordRel: rootsInfo.rootsWordRel,
            rootCount: rootsInfo.rootCount,
          });
        }
      }
    }
  }

  private _syncTileRefitRegistration(tile: MountedTile, active: boolean): void {
    if (tile.modelId === undefined) {
      return;
    }
    if (active) {
      if (
        tile.refitByGeom === undefined ||
        tile.refitEdgeWords === undefined ||
        tile.refitEdgeWidthBytes === undefined ||
        this._transformPass === undefined ||
        !this._transformPass.hasTile(tile.modelId)
      ) {
        return;
      }
      this._transformPass.setTileRefitEdges(tile.modelId, tile.refitEdgeWords, tile.refitEdgeWidthBytes);
      for (let i = 0; i < tile.fineEntries.length; i++) {
        const fe = tile.fineEntries[i]!;
        if (
          !fe.retired &&
          fe.placements.length <= 1 &&
          fe.resource !== undefined &&
          fe.directory !== undefined
        ) {
          const refit = tile.refitByGeom.get(fe.geometry);
          if (refit !== undefined && refit.childCount === fe.resource.nodeCount * 4) {
            const dynSlotBase = this._scene.allocateResourceDynNodeBounds(fe.resource);
            this._scene.activateResourceDynNodeBounds(fe.resource);
            const rootsInfo = this._scene.getResourceRootsInfo(fe.resource);
            this._transformPass.registerTileRefitResource(tile.modelId, {
              resourceSlot: fe.resource.resourceSlot,
              dynSlotBase,
              nodeBaseWord: this._scene.getResourceNodeBase(fe.resource),
              leafMetaWords: refit.leafMetaWords,
              firstEdge: refit.firstEdge,
              directory: fe.directory,
              rootsWordRel: rootsInfo.rootsWordRel,
              rootCount: rootsInfo.rootCount,
            });
          }
        }
      }
      this._forceReselect = true;
      this._feedback.markDirty();
    } else {
      for (let i = 0; i < tile.fineEntries.length; i++) {
        const fe = tile.fineEntries[i]!;
        if (!fe.retired && fe.resource !== undefined) {
          this._scene.deactivateResourceDynNodeBounds(fe.resource);
        }
      }
    }
  }

  private _applyPrecomputedBoundsToTile(tile: MountedTile, bounds: DecodedFeatureBounds): void {
    if (bounds.geomMaxHalfWords !== undefined && bounds.geomMaxHalfWords.length >= 4) {
      const w = bounds.geomMaxHalfWords;
      const f = new Float32Array(w.buffer, w.byteOffset, w.length);
      const map = new Map<number, readonly [number, number, number]>();
      for (let i = 0; i + 3 < w.length; i += 4) {
        map.set(w[i]!, [f[i + 1]!, f[i + 2]!, f[i + 3]!]);
      }
      tile.geomMaxHalfByGeom = map;
    }
    if (
      bounds.hasNodeBounds &&
      bounds.nodeGeoms !== undefined &&
      bounds.nodeQuantHeader !== undefined &&
      bounds.nodeCentroidWords !== undefined
    ) {
      const map = new Map<number, { readonly quantHeader: Float32Array; readonly words: Uint32Array }>();
      const quantHeader = bounds.nodeQuantHeader;
      const allWords = bounds.nodeCentroidWords;
      for (let i = 0; i < bounds.nodeGeoms.length; i++) {
        const g = bounds.nodeGeoms[i]!;
        const start = g.startRecord * 3;
        const end = start + g.childCount * 3;
        if (end <= allWords.length) {
          map.set(g.geometry, { quantHeader, words: allWords.subarray(start, end) });
        }
      }
      tile.nodeCentroidByGeom = map;
    }
    if (
      bounds.hasNodeRefit &&
      bounds.refitGeoms !== undefined &&
      bounds.refitLeafMetaWords !== undefined &&
      bounds.refitEdgeWords !== undefined &&
      bounds.refitEdgeWidthBytes !== undefined
    ) {
      const map = new Map<
        number,
        { readonly childCount: number; readonly leafMetaWords: Uint32Array; readonly firstEdge: number }
      >();
      const allMeta = bounds.refitLeafMetaWords;
      for (let i = 0; i < bounds.refitGeoms.length; i++) {
        const g = bounds.refitGeoms[i]!;
        const end = g.firstLeaf + g.leafCount;
        if (end <= allMeta.length) {
          map.set(g.geometry, {
            childCount: g.childCount,
            leafMetaWords: allMeta.subarray(g.firstLeaf, end),
            firstEdge: g.firstEdge,
          });
        }
      }
      tile.refitByGeom = map;
      tile.refitEdgeWords = bounds.refitEdgeWords;
      tile.refitEdgeWidthBytes = bounds.refitEdgeWidthBytes;
    }
    for (const [geom, res] of tile.bootResByGeom) {
      this._applyPrecomputedBoundsToResource(tile, geom, res, false);
    }
    for (let i = 0; i < tile.fineEntries.length; i++) {
      const fe = tile.fineEntries[i]!;
      if (!fe.retired && fe.resource !== undefined) {
        this._applyPrecomputedBoundsToResource(tile, fe.geometry, fe.resource, true, fe.directory);
      }
    }
    if (tile.transformActive) {
      this._syncTileRefitRegistration(tile, true);
    }
    this._forceReselect = true;
    this._feedback.markDirty();
  }

  private _retireFineEntry(entry: UnifiedFineEntry): void {
    this._recentlyOutside.delete(entry);
    const key = entry.key;
    this._releaseFineGpu(entry, true);
    this._poolSaturated = false;
    if (this._pool.occupancyRatio < 0.9) {
      this._clearEvictedSuppression();
    }
    if (key !== undefined && this._resources.active) {
      void this._resources.requestNativeStream({ action: 'close', key }).promise.catch(() => {});
    }
    this._selectNextFineEntry(entry.tile);
    this._forceReselect = true;
    this._feedback.markDirty();
  }

  private _clearEvictedSuppression(): void {
    if (this._evictedSuppressionCount === 0) {
      return;
    }
    for (const entry of this._activeFineEntries) {
      entry.evictedUntilMs.clear();
    }
    this._evictedSuppressionCount = 0;
  }

  private _releaseFineGpu(entry: UnifiedFineEntry, restoreBoot: boolean): void {
    entry.retired = true;
    this._activeFineEntries.delete(entry);
    this._recentlyOutside.delete(entry);
    this._queuedDetailPages.delete(entry);
    entry.queuedPages.clear();
    entry.inflightPages.clear();
    if (entry.evictedUntilMs.size > 0) {
      this._evictedSuppressionCount = Math.max(0, this._evictedSuppressionCount - entry.evictedUntilMs.size);
      entry.evictedUntilMs.clear();
    }

    for (let i = this._readyDetailPages.length - 1; i >= 0; i--) {
      if (this._readyDetailPages[i]!.entry === entry) {
        this._readyDetailPages.splice(i, 1);
      }
    }

    for (let i = 0; i < entry.placements.length; i++) {
      const p = entry.placements[i]!;
      if (p.fineInst !== undefined) {
        this._instanceToFine.delete(p.fineInst.instanceId);
        this._instanceMeta.delete(p.fineInst.instanceId);
        this._scene.removeInstance(p.fineInst);
        p.fineInst = undefined;
      }
      if (restoreBoot && !entry.tile.destroyed) {
        this._scene.setInstanceVisible(p.bootInst, entry.tile.visible);
        if (entry.tile.modelId !== undefined) {
          this._styles.syncComponentInstance(entry.tile.modelId, p.component, p.bootInst);
        }
      }
    }
    if (restoreBoot && !entry.tile.destroyed && entry.tile.modelId !== undefined) {
      const bootHandle = entry.tile.bootPageByGeom.get(entry.geometry);
      if (bootHandle !== undefined) {
        this._styles.onPageResident(
          entry.tile.modelId,
          false,
          entry.geometry,
          0,
          bootHandle.clusterSlots,
          bootHandle
        );
      }
    }

    for (let p = 0; p < entry.pages.length; p++) {
      const page = entry.pages[p];
      if (page !== undefined) {
        if (entry.tile.modelId !== undefined) {
          this._styles.onPageEvicted(entry.tile.modelId, true, entry.geometry, p, page.handle);
        }
        this._clearPickSlots(page.handle.clusterSlots);
        this._pool.releasePage(page.handle, true);
        entry.pages[p] = undefined;
      }
    }

    if (entry.resource !== undefined) {
      if (entry.tile.modelId !== undefined) {
        this._transformPass?.unregisterTileRefitResource(entry.tile.modelId, entry.resource.resourceSlot);
      }
      this._scene.unregisterResource(entry.resource);
      entry.resource = undefined;
    }
    entry.key = undefined;
    entry.directory = undefined;
    entry.routing = undefined;
    entry.pages = [];
  }

  private _applyFeedback(submissionSerial: number): void {
    this._pool.advanceEpoch();
    const now = performance.now();
    const occupancy = this._pool.occupancyRatio;
    if (occupancy < 0.85) {
      this._clearEvictedSuppression();
    }
    if (this._poolSaturated && (occupancy < 0.9 || this._pool.coldEvictableChunkCount() >= 64)) {
      this._poolSaturated = false;
    }
    let hasQueued = false;
    for (const entry of this._activeFineEntries) {
      const dir = entry.directory;
      if (entry.retired || dir === undefined) {
        continue;
      }
      const pageCount = dir.pages.length;

      // Transitively close wantedMask and usedMask over DAG dependencies in linear O(P + E) time
      // so every active page and its ancestor dependency chain is touched at most once per epoch.
      let changed = true;
      while (changed) {
        changed = false;
        for (let p = pageCount - 1; p >= 1; p--) {
          const pWord = p >>> 5;
          if (pWord >= entry.wantedMask.length) {
            continue;
          }
          const pBit = (1 << (p & 31)) >>> 0;
          const isW = (entry.wantedMask[pWord]! & pBit) !== 0;
          const isU = (entry.usedMask[pWord]! & pBit) !== 0;
          if (!isW && !isU) {
            continue;
          }
          const deps = dir.pages[p]!.dependencies;
          for (let d = 0; d < deps.length; d++) {
            const dep = deps[d]!;
            if (dep >= 1) {
              const dWord = dep >>> 5;
              const dBit = (1 << (dep & 31)) >>> 0;
              if (dWord < entry.wantedMask.length) {
                if (isW && (entry.wantedMask[dWord]! & dBit) === 0) {
                  entry.wantedMask[dWord] = (entry.wantedMask[dWord]! | dBit) >>> 0;
                  changed = true;
                }
                if (isU && (entry.usedMask[dWord]! & dBit) === 0) {
                  entry.usedMask[dWord] = (entry.usedMask[dWord]! | dBit) >>> 0;
                  changed = true;
                }
              }
            }
          }
        }
      }

      for (let p = 1; p < pageCount; p++) {
        const bit = (1 << (p & 31)) >>> 0;
        const wIdx = p >>> 5;
        const isWanted = wIdx < entry.wantedMask.length && (entry.wantedMask[wIdx]! & bit) !== 0;
        const isUsed = wIdx < entry.usedMask.length && (entry.usedMask[wIdx]! & bit) !== 0;
        const resPage = entry.pages[p];
        if (resPage !== undefined) {
          if (isWanted || isUsed) {
            this._pool.touchPage(resPage.handle);
          }
          if (resPage.initialPin && submissionSerial >= resPage.installedSerial) {
            resPage.initialPin = false;
            this._pool.unpinPage(resPage.handle);
          }
          entry.queuedPages.delete(p);
        } else if (isWanted) {
          const suppressedUntil = entry.evictedUntilMs.get(p);
          let suppressed = false;
          if (suppressedUntil !== undefined) {
            if (now < suppressedUntil || occupancy >= 0.92) {
              suppressed = true;
            } else {
              entry.evictedUntilMs.delete(p);
              this._evictedSuppressionCount = Math.max(0, this._evictedSuppressionCount - 1);
            }
          }
          if (!suppressed && !entry.inflightPages.has(p)) {
            entry.queuedPages.add(p);
          } else if (suppressed) {
            entry.queuedPages.delete(p);
          }
        } else {
          entry.queuedPages.delete(p);
          if (!entry.inflightPages.has(p) && p < entry.pagePriority.length) {
            entry.pagePriority[p] = 0;
          }
        }
      }

      entry.wantedMask.fill(0);
      entry.usedMask.fill(0);

      if (entry.queuedPages.size > 0) {
        this._queuedDetailPages.set(entry, entry.queuedPages);
        hasQueued = true;
      } else {
        this._queuedDetailPages.delete(entry);
      }
    }

    if (hasQueued && !this._detailFetchScheduled) {
      this._detailFetchScheduled = true;
      queueMicrotask(() => {
        this._detailFetchScheduled = false;
        this._scheduleDetailFetches();
      });
    }
  }

  private _handleDetailPageEvicted(entry: UnifiedFineEntry, pageIndex: number): void {
    const page = entry.pages[pageIndex];
    if (page !== undefined) {
      if (entry.tile.modelId !== undefined) {
        this._styles.onPageEvicted(entry.tile.modelId, true, entry.geometry, pageIndex, page.handle);
      }
      this._clearPickSlots(page.handle.clusterSlots);
      for (let i = 0; i < page.pinnedDeps.length; i++) {
        const dep = page.pinnedDeps[i]!;
        if (this._pool.isPageAlive(dep.handle)) {
          // Refresh newly unpinned parent dependency epoch so releasing a child never triggers
          // an immediate cascading eviction of still-needed ancestor pages at the LRU head.
          this._pool.touchPage(dep.handle);
          if (dep.handle.pinCount > 0) {
            this._pool.unpinPage(dep.handle);
          }
        }
      }
      entry.pages[pageIndex] = undefined;
    }
    if (!entry.retired && entry.resource !== undefined) {
      if (!entry.evictedUntilMs.has(pageIndex)) {
        this._evictedSuppressionCount++;
      }
      entry.evictedUntilMs.set(pageIndex, performance.now() + EVICTED_RELOAD_COOLDOWN_MS);
      if (!this._evictResetCamValid) {
        this._evictResetCamPos.x = this._camPos.x;
        this._evictResetCamPos.y = this._camPos.y;
        this._evictResetCamPos.z = this._camPos.z;
        this._evictResetCamForward.x = this._camForward.x;
        this._evictResetCamForward.y = this._camForward.y;
        this._evictResetCamForward.z = this._camForward.z;
        this._evictResetCamValid = true;
      }
      entry.queuedPages.delete(pageIndex);
      this._scene.setPageResidency(entry.resource, pageIndex, undefined);
      this._forceReselect = true;
      this._feedback.markDirty();
    }
  }

  private _scheduleDetailFetches(): void {
    if (this._closed || this._poolSaturated || this._queuedDetailPages.size === 0) {
      return;
    }

    const byLoader = new Map<
      NaniteLoaderGroup,
      {
        readonly entry: UnifiedFineEntry;
        readonly pageIndex: number;
        readonly depsReady: boolean;
        readonly priority: number;
        readonly score: number;
        readonly request: NativeStreamPageRequest;
        readonly bytes: number;
      }[]
    >();

    for (const [entry, pages] of this._queuedDetailPages) {
      if (
        entry.retired ||
        entry.key === undefined ||
        entry.routing === undefined ||
        entry.directory === undefined
      ) {
        continue;
      }
      const loader = entry.tile.loader;
      let list = byLoader.get(loader);
      if (list === undefined) {
        list = [];
        byLoader.set(loader, list);
      }
      for (const pageIndex of pages) {
        const deps = entry.directory.pages[pageIndex]!.dependencies;
        let depsReady = true;
        for (let i = 0; i < deps.length; i++) {
          if (entry.pages[deps[i]!] === undefined) {
            depsReady = false;
            break;
          }
        }
        const routeIndex = pageIndex - 1;
        const routeUrl = entry.routing.urls[routeIndex];
        if (routeIndex < 0 || routeUrl === undefined) {
          continue;
        }
        list.push({
          entry,
          pageIndex,
          depsReady,
          priority: entry.pagePriority[pageIndex] ?? 0,
          score: entry.score,
          request: {
            action: 'page',
            key: entry.key,
            pageIndex,
            url: routeUrl,
          },
          bytes: entry.routing.bytes[routeIndex] ?? 131_072,
        });
      }
    }

    for (const [loader, items] of byLoader) {
      const cap = Math.min(8, loader.readSlots);
      const currentInflight = this._inflightBatchesByLoader.get(loader) ?? 0;
      if (currentInflight >= cap) {
        continue;
      }
      const order = new Int32Array(items.length);
      for (let i = 0; i < items.length; i++) {
        order[i] = i;
      }
      if (items.length > 1) {
        const keys = new Float64Array(items.length);
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!;
          const depsBit = item.depsReady ? 1 : 0;
          const prio = Math.min(0x00ffffff, Math.max(0, item.priority >>> 0));
          const scoreQ = Math.min(0x7fff, Math.max(0, Math.round(item.score * 16)));
          const invPage = 0x0fff - Math.min(0x0fff, Math.max(0, item.pageIndex & 0x0fff));
          keys[i] =
            depsBit * PRIORITY_KEY_DEP_STRIDE +
            prio * PRIORITY_KEY_PRIO_STRIDE +
            scoreQ * PRIORITY_KEY_SCORE_STRIDE +
            invPage;
        }
        order.sort((ia, ib) => keys[ib]! - keys[ia]!);
      }
      let cursor = 0;
      let slotsLeft = cap - currentInflight;
      while (cursor < order.length && slotsLeft > 0) {
        const batch: typeof items = [];
        let batchBytes = 0;
        const origin = new URL(items[order[cursor]!]!.request.url).origin;
        while (cursor < order.length && batch.length < MAX_DETAIL_FETCH_PAGES) {
          const item = items[order[cursor]!]!;
          if (new URL(item.request.url).origin !== origin) {
            break;
          }
          if (batch.length > 0 && batchBytes + item.bytes > MAX_DETAIL_BATCH_BYTES) {
            break;
          }
          batch.push(item);
          batchBytes += item.bytes;
          item.entry.queuedPages.delete(item.pageIndex);
          if (item.entry.queuedPages.size === 0) {
            this._queuedDetailPages.delete(item.entry);
          }
          item.entry.inflightPages.add(item.pageIndex);
          if (item.pageIndex < item.entry.pagePriority.length) {
            item.entry.pagePriority[item.pageIndex] = 0;
          }
          cursor++;
        }
        slotsLeft--;
        void this._fetchDetailBatch(loader, batch);
      }
    }
  }

  private async _fetchDetailBatch(
    loader: NaniteLoaderGroup,
    batch: readonly {
      readonly entry: UnifiedFineEntry;
      readonly pageIndex: number;
      readonly request: NativeStreamPageRequest;
    }[]
  ): Promise<void> {
    this._inflightBatchesByLoader.set(loader, (this._inflightBatchesByLoader.get(loader) ?? 0) + 1);
    const controller = new AbortController();
    let op: ResourceOperation<NativeStreamResult> | undefined;
    try {
      const release = await loader.reads.acquire(controller.signal);
      let result: NativeStreamResult;
      try {
        op = this._resources.requestNativeStream({
          action: 'preparePages',
          pages: batch.map((b) => b.request),
        });
        this._activeDetailReads.add(op);
        result = await op.promise;
      } finally {
        release();
      }
      if (result.kind === 'preparedPages') {
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i]!;
          const row = result.rows[i];
          if (
            !this._closed &&
            !item.entry.retired &&
            row !== undefined &&
            row.kind === 'page' &&
            item.entry.pages[item.pageIndex] === undefined
          ) {
            this._readyDetailPages.push({ entry: item.entry, pageIndex: item.pageIndex, result: row });
          }
        }
        if (this._readyDetailPages.length > 0) {
          this._scheduleDetailDrain();
        }
      }
    } catch {
      // Retired/canceled batch drops cleanly.
    } finally {
      if (op !== undefined) {
        this._activeDetailReads.delete(op);
      }
      for (const item of batch) {
        item.entry.inflightPages.delete(item.pageIndex);
      }
      const rem = (this._inflightBatchesByLoader.get(loader) ?? 1) - 1;
      if (rem <= 0) {
        this._inflightBatchesByLoader.delete(loader);
      } else {
        this._inflightBatchesByLoader.set(loader, rem);
      }
      if (!this._closed && this._queuedDetailPages.size > 0 && !this._detailFetchScheduled) {
        this._detailFetchScheduled = true;
        queueMicrotask(() => {
          this._detailFetchScheduled = false;
          this._scheduleDetailFetches();
        });
      }
    }
  }

  private _detailFrameBudget(): {
    readonly maxInstalls: number;
    readonly maxMs: number;
    readonly maxBytes: number;
  } {
    if (this._hadSubmittedFrame && this._styles.hasActiveFeatureTransforms) {
      return {
        maxInstalls: ACTIVE_STYLE_DETAIL_INSTALLS_PER_FRAME,
        maxMs: ACTIVE_STYLE_DETAIL_INSTALL_MS_PER_FRAME,
        maxBytes: ACTIVE_STYLE_DETAIL_BYTES_PER_FRAME,
      };
    }
    const burst = performance.now() < this._burstUntilMs;
    return {
      maxInstalls: burst ? BURST_DETAIL_INSTALLS_PER_FRAME : MAX_DETAIL_INSTALLS_PER_FRAME,
      maxMs: burst ? BURST_DETAIL_INSTALL_MS_PER_FRAME : MAX_DETAIL_INSTALL_MS_PER_FRAME,
      maxBytes: burst ? BURST_DETAIL_BYTES_PER_FRAME : STEADY_DETAIL_BYTES_PER_FRAME,
    };
  }

  private _pickReadyDetailBatch(
    wantEncoded: boolean,
    budget: { readonly maxInstalls: number; readonly maxBytes: number }
  ): { readonly picked: ReadyDetailItem[]; readonly subBytes: number } {
    const picked: ReadyDetailItem[] = [];
    const usedEntries = new Set<UnifiedFineEntry>();
    const deferred: ReadyDetailItem[] = [];
    let subBytes = 0;

    const align = this._backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

    for (let i = 0; i < this._readyDetailPages.length; i++) {
      const item = this._readyDetailPages[i]!;
      if (
        item.entry.retired ||
        item.entry.pages[item.pageIndex] !== undefined ||
        item.entry.directory === undefined
      ) {
        continue;
      }
      const deps = item.entry.directory.pages[item.pageIndex]!.dependencies;
      let depsReady = true;
      for (let d = 0; d < deps.length; d++) {
        if (item.entry.pages[deps[d]!] === undefined) {
          depsReady = false;
          break;
        }
      }
      const sameEnc = (item.result.data.encoding !== undefined) === wantEncoded;
      const stepBytes = alignBytes(Math.max(4, Math.ceil(item.result.data.source.byteLength / 4) * 4));
      const isFirstOfFrame = this._detailInstallBytesThisFrame === 0 && picked.length === 0;
      if (
        depsReady &&
        sameEnc &&
        !usedEntries.has(item.entry) &&
        this._detailInstallsThisFrame + picked.length < budget.maxInstalls &&
        (isFirstOfFrame ||
          (this._detailInstallBytesThisFrame + subBytes + stepBytes <= budget.maxBytes &&
            subBytes + stepBytes <= MAX_DETAIL_BATCH_BYTES))
      ) {
        usedEntries.add(item.entry);
        picked.push(item);
        subBytes += stepBytes;
      } else {
        deferred.push(item);
      }
    }

    this._readyDetailPages.length = 0;
    this._readyDetailPages.push(...deferred);
    return { picked, subBytes };
  }

  private _prepareAndEncodeDetailInstall(
    encoder: GPUCommandEncoder,
    picked: readonly ReadyDetailItem[],
    sourceBuffer: GPUBuffer,
    ranges: readonly { readonly offset: number; readonly size: number }[]
  ): {
    readonly tx: NaniteBatchInstallTransaction | undefined;
    readonly preparedItems: {
      readonly item: ReadyDetailItem;
      readonly rangeIndex: number;
      readonly reserved: ReservedPage;
      readonly pinnedDeps: ResidentDetailPage[];
    }[];
  } {
    const preparedItems: {
      readonly item: ReadyDetailItem;
      readonly rangeIndex: number;
      readonly reserved: ReservedPage;
      readonly pinnedDeps: ResidentDetailPage[];
    }[] = [];
    for (let i = 0; i < picked.length; i++) {
      const item = picked[i]!;
      if (
        item.entry.retired ||
        item.entry.directory === undefined ||
        item.entry.pages[item.pageIndex] !== undefined
      ) {
        continue;
      }
      const dir = item.entry.directory;
      const deps = dir.pages[item.pageIndex]!.dependencies;
      const pinnedDeps: ResidentDetailPage[] = [];
      let depsMissing = false;
      for (let d = 0; d < deps.length; d++) {
        const depPage = item.entry.pages[deps[d]!];
        if (depPage === undefined) {
          depsMissing = true;
          break;
        }
        this._pool.pinPage(depPage.handle);
        pinnedDeps.push(depPage);
      }
      if (depsMissing) {
        for (const dep of pinnedDeps) {
          this._pool.unpinPage(dep.handle);
        }
        continue;
      }

      const pageInfo = dir.pages[item.pageIndex]!;
      const boxes = computeQuantizedClusterBoxes(item.result.data, dir, item.pageIndex);
      let reserved = this._pool.planAndReservePage(
        item.entry.pageOwner,
        item.pageIndex,
        item.result.data,
        pageInfo.vertexBase,
        { clusterBounds: boxes, cullMode: 0, blend: false }
      );
      if (reserved === undefined && this._evictOldestOutsideEntry()) {
        reserved = this._pool.planAndReservePage(
          item.entry.pageOwner,
          item.pageIndex,
          item.result.data,
          pageInfo.vertexBase,
          { clusterBounds: boxes, cullMode: 0, blend: false }
        );
      }
      if (reserved === undefined) {
        this._poolSaturated = true;
        this._readyDetailPages.length = 0;
        for (const qSet of this._queuedDetailPages.values()) {
          qSet.clear();
        }
        this._queuedDetailPages.clear();
        for (const dep of pinnedDeps) {
          if (this._pool.isPageAlive(dep.handle) && dep.handle.pinCount > 0) {
            this._pool.unpinPage(dep.handle);
          }
        }
        break;
      }
      preparedItems.push({ item, rangeIndex: i, reserved, pinnedDeps });
    }

    if (preparedItems.length === 0) {
      return { tx: undefined, preparedItems };
    }

    const installItems: NaniteBatchInstallItem[] = [];
    for (const prep of preparedItems) {
      const { item, rangeIndex, reserved } = prep;
      const dir = item.entry.directory!;
      const directDeps = dir.pages[item.pageIndex]!.dependencies;
      const resolveRef = (logicalVertex: number): ResolvedVertexTarget | undefined => {
        for (let d = 0; d < directDeps.length; d++) {
          const depPage = item.entry.pages[directDeps[d]!];
          if (depPage !== undefined) {
            const target = _resolveInPage(depPage, dir.pages[directDeps[d]!]!, logicalVertex);
            if (target !== undefined) {
              return target;
            }
          }
        }
        for (let p = 0; p < item.entry.pages.length; p++) {
          const depPage = item.entry.pages[p];
          if (depPage !== undefined) {
            const target = _resolveInPage(depPage, dir.pages[p]!, logicalVertex);
            if (target !== undefined) {
              return target;
            }
          }
        }
        return undefined;
      };

      installItems.push({
        reserved,
        sourceBinding: {
          buffer: sourceBuffer,
          offset: ranges[rangeIndex]!.offset,
          size: ranges[rangeIndex]!.size,
        },
        rawParameters: item.result.data.parameters,
        resolveExternalRef: resolveRef,
      });
    }

    try {
      const tx = this._pool.encodeInstallBatch(encoder, installItems);
      return { tx, preparedItems };
    } catch (error) {
      for (const { reserved, pinnedDeps } of preparedItems) {
        this._pool.releaseReservation(reserved);
        for (const dep of pinnedDeps) {
          if (dep.handle.pinCount > 0) {
            this._pool.unpinPage(dep.handle);
          }
        }
      }
      throw error;
    }
  }

  private _encodeFrameDetailInstall(encoder: GPUCommandEncoder): void {
    if (this._closed || this._pendingFrameDetailInstall !== undefined) {
      return;
    }
    const budget = this._detailFrameBudget();
    if (
      this._detailInstallsThisFrame >= budget.maxInstalls ||
      this._detailInstallMsThisFrame >= budget.maxMs
    ) {
      return;
    }
    const t0 = performance.now();

    // 1. Prefer an already GPU-decoded meshopt batch produced asynchronously, coalescing its install into the main frame encoder.
    if (this._decodedDetailReady !== undefined) {
      const ready = this._decodedDetailReady;
      this._decodedDetailReady = undefined;
      let tx: NaniteBatchInstallTransaction | undefined;
      let preparedItems: {
        readonly item: ReadyDetailItem;
        readonly rangeIndex: number;
        readonly reserved: ReservedPage;
        readonly pinnedDeps: ResidentDetailPage[];
      }[] = [];
      try {
        const res = this._prepareAndEncodeDetailInstall(
          encoder,
          ready.picked,
          ready.decodedBatch.buffer,
          ready.decodedBatch.ranges
        );
        tx = res.tx;
        preparedItems = res.preparedItems;
      } catch {
        ready.decodedBatch.release();
        return;
      }
      if (tx === undefined) {
        ready.decodedBatch.release();
      } else {
        this._pendingFrameDetailInstall = {
          tx,
          preparedItems,
          decodedBatch: ready.decodedBatch,
          stagingBacking: undefined,
        };
        this._detailInstallsThisFrame += preparedItems.length;
        this._detailInstallBytesThisFrame += ready.subBytes;
        this._detailInstallMsThisFrame += performance.now() - t0;
      }
      return;
    }

    // 2. Otherwise pick raw (unencoded) ready detail pages within frame budget and install directly in the main frame encoder.
    if (this._readyDetailPages.length === 0) {
      return;
    }
    const { picked, subBytes } = this._pickReadyDetailBatch(false, budget);
    if (picked.length === 0) {
      return;
    }
    const align = this._backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;
    const ranges: { offset: number; size: number }[] = [];
    let off = 0;
    for (const p of picked) {
      const padded = Math.max(4, Math.ceil(p.result.data.source.byteLength / 4) * 4);
      const aligned = alignBytes(off);
      ranges.push({ offset: aligned, size: padded });
      off = aligned + padded;
    }
    const staged = this._stageSourceBytes(off, 'nanite unified detail staging', (dst) => {
      for (let i = 0; i < picked.length; i++) {
        dst.set(new Uint8Array(picked[i]!.result.data.source), ranges[i]!.offset);
      }
    });
    if (staged === undefined) {
      return;
    }
    let tx: NaniteBatchInstallTransaction | undefined;
    let preparedItems: {
      readonly item: ReadyDetailItem;
      readonly rangeIndex: number;
      readonly reserved: ReservedPage;
      readonly pinnedDeps: ResidentDetailPage[];
    }[] = [];
    try {
      const res = this._prepareAndEncodeDetailInstall(encoder, picked, staged.buffer, ranges);
      tx = res.tx;
      preparedItems = res.preparedItems;
    } catch {
      if (staged.transient !== undefined) {
        this._backend.buffers!.releaseBacking(staged.transient);
      }
      return;
    }
    if (tx === undefined) {
      if (staged.transient !== undefined) {
        this._backend.buffers!.releaseBacking(staged.transient);
      }
    } else {
      this._pendingFrameDetailInstall = {
        tx,
        preparedItems,
        decodedBatch: undefined,
        stagingBacking: staged.transient,
      };
      this._detailInstallsThisFrame += preparedItems.length;
      this._detailInstallBytesThisFrame += subBytes;
      this._detailInstallMsThisFrame += performance.now() - t0;
    }
  }

  private _settleFrameDetailInstall(submitted: boolean): void {
    const pending = this._pendingFrameDetailInstall;
    if (pending === undefined) {
      return;
    }
    this._pendingFrameDetailInstall = undefined;
    this._finalizeDetailInstallBatch(
      submitted,
      pending.tx,
      pending.preparedItems,
      pending.decodedBatch,
      pending.stagingBacking
    );
  }

  private _scheduleDetailDrain(): void {
    if (this._detailDrainScheduled || this._closed) {
      return;
    }
    // After the first rendered frame, raw pages are installed inline in encode(encoder) without extra queue.submit.
    // Only schedule the async drain microtask when meshopt GPU decoding is needed (or before the first frame).
    if (this._hadSubmittedFrame) {
      if (this._decodedDetailReady !== undefined) {
        return;
      }
      let hasEncoded = false;
      for (let i = 0; i < this._readyDetailPages.length; i++) {
        if (this._readyDetailPages[i]!.result.data.encoding !== undefined) {
          hasEncoded = true;
          break;
        }
      }
      if (!hasEncoded) {
        return;
      }
    }
    this._detailDrainScheduled = true;
    queueMicrotask(() => {
      this._detailDrainScheduled = false;
      this._detailDrainPromise ??= this._drainDetailInstalls().finally(() => {
        this._detailDrainPromise = undefined;
      });
    });
  }

  private async _drainDetailInstalls(): Promise<void> {
    if (this._closed) {
      return;
    }
    try {
      const budget = this._detailFrameBudget();
      while (
        !this._closed &&
        this._readyDetailPages.length > 0 &&
        this._detailInstallsThisFrame < budget.maxInstalls &&
        this._detailInstallMsThisFrame < budget.maxMs &&
        (this._detailInstallBytesThisFrame === 0 || this._detailInstallBytesThisFrame < budget.maxBytes)
      ) {
        if (this._hadSubmittedFrame) {
          // Decode at most one encoded meshopt batch ahead for the next main frame's inline install.
          if (this._decodedDetailReady !== undefined) {
            break;
          }
          const { picked, subBytes } = this._pickReadyDetailBatch(true, budget);
          if (picked.length === 0) {
            break;
          }
          const t0 = performance.now();
          const decoder = await this._getDecoder();
          if (this._closed) {
            break;
          }
          const decodedBatch = await decoder.decodeBlocks(picked.map((p) => _meshoptInputs(p.result.data)));
          if (this._closed) {
            decodedBatch.release();
            break;
          }
          this._decodedDetailReady = { picked, decodedBatch, subBytes };
          this._detailInstallMsThisFrame += performance.now() - t0;
          // Stop after staging one decoded batch; encode(encoder) installs it in the main command buffer.
          break;
        }

        const wantEncoded = this._readyDetailPages[0]!.result.data.encoding !== undefined;
        const { picked, subBytes } = this._pickReadyDetailBatch(wantEncoded, budget);
        if (picked.length === 0) {
          break;
        }

        const t0 = performance.now();
        await this._installDetailSubBatch(picked, wantEncoded);
        this._detailInstallMsThisFrame += performance.now() - t0;
        this._detailInstallsThisFrame += picked.length;
        this._detailInstallBytesThisFrame += subBytes;
      }
    } finally {
    }
  }

  private async _installDetailSubBatch(picked: readonly ReadyDetailItem[], encoded: boolean): Promise<void> {
    const align = this._backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

    let decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>> | undefined;
    let stagingBacking: ManagedBufferBacking | undefined;
    let sourceBuffer: GPUBuffer;
    const ranges: { offset: number; size: number }[] = [];
    let preparedItems: {
      readonly item: ReadyDetailItem;
      readonly rangeIndex: number;
      readonly reserved: ReservedPage;
      readonly pinnedDeps: ResidentDetailPage[];
    }[] = [];
    let tx: NaniteBatchInstallTransaction | undefined;
    let accepted = false;

    try {
      if (encoded) {
        const decoder = await this._getDecoder();
        if (this._closed) {
          return;
        }
        decodedBatch = await decoder.decodeBlocks(picked.map((p) => _meshoptInputs(p.result.data)));
        sourceBuffer = decodedBatch.buffer;
        for (const r of decodedBatch.ranges) {
          ranges.push(r);
        }
      } else {
        let off = 0;
        for (const p of picked) {
          const padded = Math.max(4, Math.ceil(p.result.data.source.byteLength / 4) * 4);
          const aligned = alignBytes(off);
          ranges.push({ offset: aligned, size: padded });
          off = aligned + padded;
        }
        const staged = this._stageSourceBytes(off, 'nanite unified detail staging', (dst) => {
          for (let i = 0; i < picked.length; i++) {
            dst.set(new Uint8Array(picked[i]!.result.data.source), ranges[i]!.offset);
          }
        });
        if (staged === undefined) {
          return;
        }
        stagingBacking = staged.transient;
        sourceBuffer = staged.buffer;
      }

      if (this._closed) {
        return;
      }

      const encoder = this._backend.createTextureWorkEncoder();
      const res = this._prepareAndEncodeDetailInstall(encoder, picked, sourceBuffer, ranges);
      tx = res.tx;
      preparedItems = res.preparedItems;
      if (tx === undefined) {
        return;
      }
      this._backend.submitTextureWork(encoder);
      accepted = true;
    } finally {
      this._finalizeDetailInstallBatch(accepted, tx, preparedItems, decodedBatch, stagingBacking);
    }
  }

  private _finalizeDetailInstallBatch(
    accepted: boolean,
    tx: NaniteBatchInstallTransaction | undefined,
    preparedItems: readonly {
      readonly item: ReadyDetailItem;
      readonly rangeIndex: number;
      readonly reserved: ReservedPage;
      readonly pinnedDeps: ResidentDetailPage[];
    }[],
    decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>> | undefined,
    stagingBacking: ManagedBufferBacking | undefined
  ): void {
    const handles = tx !== undefined ? tx.settle(accepted) : [];
    const deferredByModel = new Map<
      number,
      {
        readonly entry: UnifiedFineEntry;
        readonly pageIndex: number;
        readonly handle: ResidentPageHandle;
        readonly record: ResidentDetailPage;
      }[]
    >();
    for (let i = 0; i < handles.length; i++) {
      const handle = handles[i];
      const { item, pinnedDeps } = preparedItems[i]!;
      if (handle !== undefined) {
        if (this._closed || item.entry.retired || item.entry.resource === undefined) {
          for (const dep of pinnedDeps) {
            if (dep.handle.pinCount > 0) {
              this._pool.unpinPage(dep.handle);
            }
          }
          this._pool.releasePage(handle, true);
        } else {
          const pageInfo = item.entry.directory!.pages[item.pageIndex]!;
          const modelId = item.entry.tile.modelId;
          const needsPrebind =
            modelId !== undefined &&
            this._styles.needsFeatureBindingForGeometry(modelId, item.entry.geometry);
          const record: ResidentDetailPage = {
            handle,
            installedSerial: needsPrebind ? Number.MAX_SAFE_INTEGER : this._backend.frameSubmissionSerial + 2,
            initialPin: true,
            pinnedDeps,
            vertexStart: pageInfo.vertexBase,
            clusterStarts: _extractPageClusterVertexStarts(pageInfo),
          };
          item.entry.pages[item.pageIndex] = record;
          this._recordPickSlots(item.pageIndex, handle.clusterSlots);
          if (needsPrebind) {
            let list = deferredByModel.get(modelId!);
            if (list === undefined) {
              list = [];
              deferredByModel.set(modelId!, list);
            }
            list.push({ entry: item.entry, pageIndex: item.pageIndex, handle, record });
          } else {
            this._scene.setPageResidency(item.entry.resource, item.pageIndex, handle.clusterSlots);
            if (modelId !== undefined) {
              this._styles.onPageResident(
                modelId,
                true,
                item.entry.geometry,
                item.pageIndex,
                handle.clusterSlots,
                handle
              );
            }
            this._forceReselect = true;
            this._feedback.markDirty();
          }
        }
      } else {
        for (const dep of pinnedDeps) {
          if (dep.handle.pinCount > 0) {
            this._pool.unpinPage(dep.handle);
          }
        }
      }
    }
    if (tx === undefined) {
      for (const { reserved, pinnedDeps } of preparedItems) {
        this._pool.releaseReservation(reserved);
        for (const dep of pinnedDeps) {
          if (dep.handle.pinCount > 0) {
            this._pool.unpinPage(dep.handle);
          }
        }
      }
    }
    decodedBatch?.release();
    if (stagingBacking !== undefined) {
      this._backend.buffers!.releaseBacking(stagingBacking);
    }

    for (const [modelId, list] of deferredByModel) {
      void this._styles
        .bindPagesBeforePublish(
          modelId,
          list.map((d) => ({
            isFine: true,
            geometry: d.entry.geometry,
            pageIndex: d.pageIndex,
            clusterSlots: d.handle.clusterSlots,
            handle: d.handle,
          }))
        )
        .then(
          (boundOk) => boundOk,
          () => false
        )
        .then((boundOk) => {
          let publishedAny = false;
          for (let i = 0; i < list.length; i++) {
            const d = list[i]!;
            const res = d.entry.resource;
            const stillOwnsSlot =
              !this._closed &&
              !d.entry.retired &&
              res !== undefined &&
              d.entry.pages[d.pageIndex] === d.record &&
              this._pool.isPageAlive(d.handle);
            if (boundOk && stillOwnsSlot && res !== undefined) {
              this._pool.touchPage(d.handle);
              d.record.installedSerial = this._backend.frameSubmissionSerial + 2;
              this._scene.setPageResidency(res, d.pageIndex, d.handle.clusterSlots);
              publishedAny = true;
            } else {
              this._styles.onPageEvicted(modelId, true, d.entry.geometry, d.pageIndex, d.handle);
              // If pre-binding failed while the entry still held this unpublished page, roll it back cleanly.
              if (d.entry.pages[d.pageIndex] === d.record) {
                d.entry.pages[d.pageIndex] = undefined;
                this._clearPickSlots(d.handle.clusterSlots);
                for (const dep of d.record.pinnedDeps) {
                  if (dep.handle.pinCount > 0) {
                    this._pool.unpinPage(dep.handle);
                  }
                }
                if (this._pool.isPageAlive(d.handle)) {
                  this._pool.releasePage(d.handle, true);
                }
              }
            }
          }
          if (publishedAny) {
            this._forceReselect = true;
            this._feedback.markDirty();
          }
        });
    }
  }

  private async _getDecoder(): Promise<MeshoptGpuDecoder> {
    if (this._decoder !== undefined) {
      return this._decoder;
    }
    this._decoderPromise ??= MeshoptGpuDecoder.create(this._backend).then((d) => {
      this._decoder = d;
      return d;
    });
    return this._decoderPromise;
  }

  private _uploadRawBuffer(bytes: ArrayBuffer, usage: GPUBufferUsageFlags, tracker: GPUBuffer[]): GPUBuffer {
    const buffer = this._backend.createBufferResource({
      size: bytes.byteLength,
      usage,
      mappedAtCreation: true,
    });
    tracker.push(buffer);
    new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(bytes));
    buffer.unmap();
    return buffer;
  }

  private _recordPickSlots(pageIndex: number, clusterSlots: Uint32Array): void {
    let maxSlot = -1;
    for (let i = 0; i < clusterSlots.length; i++) {
      if (clusterSlots[i]! > maxSlot) {
        maxSlot = clusterSlots[i]!;
      }
    }
    if (maxSlot >= this._slotPageIndex.length) {
      let nextLen = this._slotPageIndex.length;
      while (nextLen <= maxSlot) {
        nextLen *= 2;
      }
      const nextPages = new Int32Array(nextLen).fill(-1);
      nextPages.set(this._slotPageIndex);
      const nextLocals = new Uint16Array(nextLen);
      nextLocals.set(this._slotLocalCluster);
      this._slotPageIndex = nextPages;
      this._slotLocalCluster = nextLocals;
    }
    for (let i = 0; i < clusterSlots.length; i++) {
      const slot = clusterSlots[i]!;
      this._slotPageIndex[slot] = pageIndex;
      this._slotLocalCluster[slot] = i;
    }
  }

  private _clearPickSlots(clusterSlots: Uint32Array): void {
    for (let i = 0; i < clusterSlots.length; i++) {
      const slot = clusterSlots[i]!;
      if (slot < this._slotPageIndex.length) {
        this._slotPageIndex[slot] = -1;
      }
    }
  }
}

function _meshoptInputs(data: NativeGeometryData): readonly MeshoptGpuInput[] {
  const encoding = data.encoding!;
  return encoding.chunks.map((chunk) => ({
    source: new Uint8Array(data.source, chunk.byteOffset, chunk.storedByteLength),
    mode: encoding.mode,
    stride: encoding.stride,
    byteLength: chunk.byteLength,
    paddedByteLength: chunk.paddedByteLength,
  }));
}

function _extractPageClusterVertexStarts(page: NativeLodDirectory['pages'][number]): Uint32Array {
  const count = nativeLodClusterCount(page.clusters);
  const out = new Uint32Array(count);
  const rows = page.clusters;
  if (rows instanceof Uint32Array) {
    for (let i = 0; i < count; i++) {
      out[i] = rows[i * nativeLodClusterStride + 3]!;
    }
  } else {
    for (let i = 0; i < count; i++) {
      out[i] = rows[i]!.vertexBase;
    }
  }
  return out;
}

function _resolveInPage(
  page: ResidentDetailPage,
  info: NativeLodDirectory['pages'][number],
  logicalVertex: number
): ResolvedVertexTarget | undefined {
  if (logicalVertex < page.vertexStart || logicalVertex >= page.vertexStart + info.vertexCount) {
    return undefined;
  }
  const starts = page.clusterStarts;
  // Cluster vertex bases within a page are monotonically non-decreasing; binary search locates owner cluster.
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid]! <= logicalVertex) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const placement = page.handle.clusters[lo]!;
  return {
    bank: placement.bank,
    clusterWordOffset: placement.chunkWordOffset,
    localVertex: logicalVertex - starts[lo]!,
  };
}

function _computeExplodedBoundingSpheres(
  bounds: BoundingSphere,
  explode: NormalizedModelExplodeOptions | undefined,
  originEcef: readonly [number, number, number],
  upEcef: readonly [number, number, number],
  layerHeightScale: number,
  manualPad: number,
  outFrustum: BoundingSphere,
  outLod: BoundingSphere
): void {
  const cx = bounds.center.x;
  const cy = bounds.center.y;
  const cz = bounds.center.z;
  const r = bounds.radius;
  const safeManual = Math.max(0, manualPad);
  if (explode === undefined || !explode.enabled || explode.progress <= 1e-5) {
    outFrustum.center.x = cx;
    outFrustum.center.y = cy;
    outFrustum.center.z = cz;
    outFrustum.radius = r + safeManual;
    outLod.center.x = cx;
    outLod.center.y = cy;
    outLod.center.z = cz;
    outLod.radius = r;
    return;
  }

  const progress = explode.progress;
  const radius = Math.max(0, explode.radius);
  const spin = explode.spin;
  const targetScale = explode.scale;
  const layerScale = Math.max(layerHeightScale, 1.0);
  const ux = upEcef[0];
  const uy = upEcef[1];
  const uz = upEcef[2];

  const rx = cx - originEcef[0];
  const ry = cy - originEcef[1];
  const rz = cz - originEcef[2];
  const relHeight = rx * ux + ry * uy + rz * uz;
  const hx = rx - ux * relHeight;
  const hy = ry - uy * relHeight;
  const hz = rz - uz * relHeight;
  const horizLen = Math.hypot(hx, hy, hz);
  const relLen = Math.hypot(rx, ry, rz);

  const scaleVal = Math.max(1 + (targetScale - 1) * progress, 0.25);
  const effHoriz = Math.max(0, r);
  const effVert = Math.max(0, r);
  const effTotal = Math.max(0, r);
  const hasSpin = Math.abs(spin) > 1e-4 || explode.mode === 'spiral';
  const effSpinAngle =
    Math.abs(spin) > 1e-4 ? Math.abs(progress * spin) : explode.mode === 'spiral' ? progress * 6.2831853 : 0;
  // Exact uncapped ||s * R(theta) - I||_2 upper bound (matches GPU explodeScaleSpinFactor in naniteHzbSample.wgsl).
  const rotDev = hasSpin
    ? Math.sqrt(
        Math.max(0, scaleVal * scaleVal - 2 * scaleVal * Math.cos(Math.min(effSpinAngle, Math.PI)) + 1)
      )
    : 0;
  const scaleSpinFactor = Math.max(Math.abs(scaleVal - 1), rotDev);
  const localSlack = scaleSpinFactor * effTotal;

  const smoothstep = (edge0: number, edge1: number, x: number): number => {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  };
  const unitDirChordBound = (err: number, baseLen: number): number => {
    if (baseLen <= 1e-6 || err >= baseLen) {
      return 2.0;
    }
    return 2.0 * Math.sin(0.5 * Math.asin(Math.min(1.0, err / baseLen)));
  };

  let dx = 0;
  let dy = 0;
  let dz = 0;
  let spread = 0;
  let ldx = 0;
  let ldy = 0;
  let ldz = 0;
  let hashJitter = 0;

  if (explode.mode === 'radial') {
    const rScale = progress * radius;
    const sMin = Math.min(1, Math.max(0, relLen - effTotal) / (layerScale * 1.15));
    const sMax = Math.min(1, (relLen + effTotal) / (layerScale * 1.15));
    const wMin = 0.25 + 1.15 * sMin * sMin;
    const wMax = 0.25 + 1.15 * sMax * sMax + 0.35;
    const wMid = 0.5 * (wMin + wMax);
    const dirNoise = layerScale * 0.095;
    if (relLen > effTotal + dirNoise) {
      const inv = (rScale * wMid) / relLen;
      dx = rx * inv;
      dy = ry * inv;
      dz = rz * inv;
      const angErr = rScale * wMax * unitDirChordBound(effTotal + dirNoise, relLen);
      spread = rScale * 0.5 * (wMax - wMin) + angErr;
    } else {
      spread = rScale * wMax;
    }
    const shellNorm = Math.min(1, relLen / (layerScale * 1.15));
    const lodW = 0.25 + 1.15 * shellNorm * shellNorm + 0.175;
    const ramp = smoothstep(0, layerScale * 0.05, relLen);
    if (relLen > 1e-4) {
      const inv = (rScale * lodW * ramp) / relLen;
      ldx = rx * inv;
      ldy = ry * inv;
      ldz = rz * inv;
    }
    hashJitter = Math.min(r * 0.5 + 3, rScale * 0.06);
  } else if (explode.mode === 'layered') {
    const vCoeff = (progress * radius * 1.1) / (layerScale * 0.75);
    const vScalar = relHeight * vCoeff;
    const vSpread = effVert * vCoeff;

    const hScale = progress * radius * 0.95;
    const rMin = Math.min(1, Math.max(0, horizLen - effHoriz) / (layerScale * 0.22));
    const rMax = Math.min(1, (horizLen + effHoriz) / (layerScale * 0.22));
    const wMin = 0.15 + 1.25 * rMin * rMin;
    const wMax = 0.15 + 1.25 * rMax * rMax + 0.22;
    const wMid = 0.5 * (wMin + wMax);
    const dirNoise = layerScale * 0.0265;
    let hdx = 0;
    let hdy = 0;
    let hdz = 0;
    let hSpread = 0;
    if (horizLen > effHoriz + dirNoise) {
      const inv = (hScale * wMid) / horizLen;
      hdx = hx * inv;
      hdy = hy * inv;
      hdz = hz * inv;
      const angErr = hScale * wMax * unitDirChordBound(effHoriz + dirNoise, horizLen);
      hSpread = hScale * 0.5 * (wMax - wMin) + angErr;
    } else {
      hSpread = hScale * wMax;
    }
    dx = hdx + ux * vScalar;
    dy = hdy + uy * vScalar;
    dz = hdz + uz * vScalar;
    spread = Math.hypot(hSpread, vSpread);

    const radialNorm = Math.min(1, horizLen / (layerScale * 0.22));
    const lodW = 0.15 + 1.25 * radialNorm * radialNorm + 0.11;
    const ramp = smoothstep(0, layerScale * 0.015, horizLen);
    let lhdx = 0;
    let lhdy = 0;
    let lhdz = 0;
    if (horizLen > 1e-4) {
      const inv = (hScale * lodW * ramp) / horizLen;
      lhdx = hx * inv;
      lhdy = hy * inv;
      lhdz = hz * inv;
    }
    ldx = lhdx + ux * vScalar;
    ldy = lhdy + uy * vScalar;
    ldz = lhdz + uz * vScalar;
    hashJitter = Math.min(r * 0.5 + 3, progress * radius * 0.04);
  } else {
    const vCoeff = (progress * radius * 0.65) / layerScale;
    const vScalar = relHeight * vCoeff;
    const vSpread = effVert * vCoeff + progress * radius * 0.25;

    const hScale = progress * radius * 1.05;
    const rMin = Math.min(1, Math.max(0, horizLen - effHoriz) / (layerScale * 0.22));
    const rMax = Math.min(1, (horizLen + effHoriz) / (layerScale * 0.22));
    const wMin = 0.25 + 1.1 * rMin;
    const wMax = 0.25 + 1.1 * rMax + 0.3;
    const wMid = 0.5 * (wMin + wMax);
    const dirNoise = layerScale * 0.0355;
    const baseTwist = progress * (2.2 + (relHeight / layerScale) * 1.6);
    const twistSpread = Math.abs(baseTwist) * 0.175 + progress * (effVert / layerScale) * 1.6;
    let hdx = 0;
    let hdy = 0;
    let hdz = 0;
    let hSpread = 0;
    let lhdx = 0;
    let lhdy = 0;
    let lhdz = 0;
    if (horizLen > 1e-4) {
      const hDirX = hx / horizLen;
      const hDirY = hy / horizLen;
      const hDirZ = hz / horizLen;
      const rawTx = uy * hDirZ - uz * hDirY + 1e-5;
      const rawTy = uz * hDirX - ux * hDirZ;
      const rawTz = ux * hDirY - uy * hDirX;
      const tLen = Math.hypot(rawTx, rawTy, rawTz) || 1;
      const tx = rawTx / tLen;
      const ty = rawTy / tLen;
      const tz = rawTz / tLen;
      const twistMid = baseTwist * 0.825;
      const ct = Math.cos(twistMid);
      const st = Math.sin(twistMid);
      const swX = hDirX * ct + tx * st;
      const swY = hDirY * ct + ty * st;
      const swZ = hDirZ * ct + tz * st;
      const swLen = Math.hypot(swX, swY, swZ) || 1;
      if (horizLen > effHoriz + dirNoise && twistSpread < 1.35) {
        const inv = (hScale * wMid) / swLen;
        hdx = swX * inv;
        hdy = swY * inv;
        hdz = swZ * inv;
        const angTotal = Math.min(
          twistSpread + Math.asin(Math.min(1.0, (effHoriz + dirNoise) / horizLen)),
          Math.PI
        );
        hSpread = hScale * 0.5 * (wMax - wMin) + 2 * hScale * wMax * Math.sin(0.5 * angTotal);
      } else {
        hSpread = hScale * wMax;
      }
      const radialNorm = Math.min(1, horizLen / (layerScale * 0.22));
      const lodW = 0.25 + 1.1 * radialNorm + 0.15;
      const ramp = smoothstep(0, layerScale * 0.02, horizLen);
      const lInv = (hScale * lodW * ramp) / swLen;
      lhdx = swX * lInv;
      lhdy = swY * lInv;
      lhdz = swZ * lInv;
    } else {
      hSpread = hScale * wMax;
    }
    dx = hdx + ux * vScalar;
    dy = hdy + uy * vScalar;
    dz = hdz + uz * vScalar;
    spread = Math.hypot(hSpread, vSpread);
    ldx = lhdx + ux * vScalar;
    ldy = lhdy + uy * vScalar;
    ldz = lhdz + uz * vScalar;
    hashJitter = Math.min(r * 0.5 + 3, progress * radius * 0.08);
  }

  outFrustum.center.x = cx + dx;
  outFrustum.center.y = cy + dy;
  outFrustum.center.z = cz + dz;
  outFrustum.radius = r + spread + localSlack + safeManual;

  outLod.center.x = cx + ldx;
  outLod.center.y = cy + ldy;
  outLod.center.z = cz + ldz;
  outLod.radius = r * scaleVal + hashJitter;
}
