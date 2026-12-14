import { Cartesian3, Matrix3, Matrix4 } from '@cesium/core';
import type { BoundingSphere, CullingVolume } from '@cesium/core';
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
  FeatureDescriptor,
  NativePreparedPageRoutes,
  NativeStreamPageRequest,
  NativeStreamPageResult,
  NativeStreamResult,
} from '../../../../shared/nanite/NativeStream.js';
import type {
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
import { NaniteCullPipeline, type NaniteCullViewInput } from './NaniteCullPipeline.js';
import { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import { NaniteFeedback, type NaniteFeedbackCallbacks } from './NaniteFeedback.js';
import { NaniteHzbPyramid } from './NaniteHzbPyramid.js';
import { NaniteStyleController, type StyleMutationOutcome, type StyleResidentPageInfo } from './NaniteStyleController.js';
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
const MAX_DETAIL_INSTALLS_PER_FRAME = 8;
const MAX_DETAIL_INSTALL_MS_PER_FRAME = 3;
const STEADY_DETAIL_BYTES_PER_FRAME = 768 * 1024;
const BURST_DETAIL_BYTES_PER_FRAME = 2 * MIB;
const INITIAL_SOURCE_STAGING_BYTES = 1 * MIB;
const MAX_SOURCE_STAGING_BYTES = 4 * MIB;
const SOURCE_STAGING_RING_SLOTS = 3;
const PRIORITY_KEY_DEP_STRIDE = 2251799813685248; // 2^51
const PRIORITY_KEY_PRIO_STRIDE = 134217728; // 2^27
const PRIORITY_KEY_SCORE_STRIDE = 4096; // 2^12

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
  readonly installedSerial: number;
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
  singleOpen: boolean;
  opening?: AbortController | undefined;
  key?: string | undefined;
  directory?: NativeLodDirectory | undefined;
  routing?: NativePreparedPageRoutes | undefined;
  resource?: NaniteResourceHandle | undefined;
  pages: (ResidentDetailPage | undefined)[];
  readonly wantedMask: Uint32Array;
  readonly usedMask: Uint32Array;
  pagePriority: Uint32Array;
  readonly queuedPages: Set<number>;
  readonly inflightPages: Set<number>;
  error?: unknown;
  retired: boolean;
}

interface MountedTile {
  readonly modelId: number | undefined;
  readonly request: MzttReadRequest;
  readonly catalog: NativePreparedBlock | undefined;
  readonly pickResolve: ResolveMztt;
  readonly loader: NaniteLoaderGroup;
  readonly bootResources: NaniteResourceHandle[];
  readonly bootPages: ResidentPageHandle[];
  readonly bootPageByGeom: Map<number, ResidentPageHandle>;
  readonly bootInstances: {
    readonly component: number;
    readonly geometry: number;
    readonly handle: NaniteInstanceHandle;
    readonly blend: boolean;
    readonly alpha: number;
    fineEntry?: UnifiedFineEntry | undefined;
  }[];
  readonly fineEntries: UnifiedFineEntry[];
  readonly fineByRow: Map<number, UnifiedFineEntry>;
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
      if (wanted) {
        entry.wantedMask[wIdx] = (entry.wantedMask[wIdx]! | bit) >>> 0;
      }
      if (used) {
        entry.usedMask[wIdx] = (entry.usedMask[wIdx]! | bit) >>> 0;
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
      (outcome) => this._applyStyleMutationOutcome(outcome)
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
    const pool = await NanitePagePool.create(backend, { maxBytes: NANITE_DEFAULT_MAX_BYTES });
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
    this._applyStyleMutationOutcome(outcome);
    return true;
  }

  private _applyStyleMutationOutcome(outcome: StyleMutationOutcome): void {
    if (outcome.occlusionDirty) {
      this._hasHzbHistory = false;
      this._cull.invalidateCommittedHistory();
      this._forceReselect = true;
      this.clusterOcclusionRevision++;
      this._feedback.markDirty();
    } else if (outcome.outlineDirty) {
      this._forceReselect = true;
      this.clusterOcclusionRevision++;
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
      const mounted: MountedTile = {
        modelId,
        request,
        catalog,
        pickResolve,
        loader,
        bootResources,
        bootPages,
        bootPageByGeom,
        bootInstances,
        fineEntries,
        fineByRow,
        openGroups: new Map(),
        lastFineGroupMs: undefined,
        visible: true,
        destroyed: false,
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
            singleOpen: false,
            pages: [],
            wantedMask: new Uint32Array(2),
            usedMask: new Uint32Array(2),
            pagePriority: new Uint32Array(0),
            queuedPages: new Set(),
            inflightPages: new Set(),
            retired: false,
          };
          fineByRow.set(row, existing);
          fineEntries.push(existing);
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
            baseBlend: item.blend,
            baseAlpha: item.alpha,
            getActiveInstance: () =>
              item.fineEntry?.placements.find((p) => p.bootInst === item.handle)?.fineInst ?? item.handle,
          })),
          isVisible: () => mounted.visible,
          getResidentPagesForGeometry: (geom: number) => {
            const pages: StyleResidentPageInfo[] = [];
            const boot = mounted.bootPageByGeom.get(geom);
            if (boot !== undefined) {
              pages.push({ isFine: false, geometry: geom, pageIndex: 0, clusterSlots: boot.clusterSlots });
            }
            for (const fe of mounted.fineEntries) {
              if (fe.geometry !== geom || fe.retired) {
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
                  });
                }
              }
            }
            return pages;
          },
        });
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
      const volume = camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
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
    const base = this._baseView;
    const height = this._backend.height;
    this._scene.updateCurrentViewTransform(this._rasterView.relativeViewProjection);
    this._flushTx = this._scene.flush(encoder);
    this._stylePool.flush();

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
      this._latestCullInput = {
        cameraPositionWC: { x: this._camPos.x, y: this._camPos.y, z: this._camPos.z },
        forwardWC: { x: this._camForward.x, y: this._camForward.y, z: this._camForward.z },
        planes: this._planes.map((p) => ({ x: p.x, y: p.y, z: p.z, w: p.w })),
        near: this._cullNear,
        projectionY: this._cullProjY,
        physicalHeight: Math.max(1, height),
        maximumPixelsPerEdge: OPENING_PIXELS,
        hysteresis: 0,
        orthographic: this._cullOrtho,
        includeResidentDemand: true,
        commitHistory: true,
      };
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
    this._cull.encodeMainCullAndBin(
      encoder,
      this._pool,
      this._scene,
      pyramidView,
      {
        ...cullInput,
        currentRelativeViewProjection: frameView.relativeViewProjection,
        currentCameraWC: frameView.positionWC,
      },
      {
        relativeViewProjection: historyValid ? this._hzbViewProjection : frameView.relativeViewProjection,
        cameraWC: historyValid ? this._hzbEye : frameView.positionWC,
        depthWidth: depth.width,
        depthHeight: depth.height,
        historyValid,
      },
      this.hasGlass,
      this._frameCommitHistory,
      this.hasActiveOutlines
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
    this._cull.encodePostCullAndGlass(
      encoder,
      this._pool,
      this._scene,
      this._hzb,
      {
        ...cullInput,
        currentRelativeViewProjection: frameView.relativeViewProjection,
        currentCameraWC: frameView.positionWC,
      },
      {
        relativeViewProjection: frameView.relativeViewProjection,
        cameraWC: frameView.positionWC,
        depthWidth: depth.width,
        depthHeight: depth.height,
        historyValid: true,
      },
      this.hasGlass,
      this._hadGlassLastClassify,
      this._frameCommitHistory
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
    this._flushTx?.settle(submitted);
    this._flushTx = undefined;
    this._stylePool.settle();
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
      if (this._readyDetailPages.length > 0 && !this._detailDrainScheduled) {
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

  private _updateFineSelection(camera: Camera, base: FrameView, volume: CullingVolume, height: number): void {
    const now = performance.now();
    const pixels = height * Math.abs(base.projection[5]!) * 0.5;
    for (const tile of this._tiles) {
      if (tile.destroyed || tile.catalog === undefined) {
        continue;
      }
      for (const entry of tile.fineEntries) {
        let best = 0;
        for (let i = 0; i < entry.placements.length; i++) {
          const p = entry.placements[i]!;
          if (volume.computeVisibility(p.bounds) === -1) {
            continue;
          }
          const d = Math.max(0.1, Cartesian3.distance(camera.positionWC, p.bounds.center) - p.bounds.radius);
          const s = (p.error * pixels) / d;
          if (s > best) {
            best = s;
          }
        }
        entry.score = best;
        if (best < CLOSING_PIXELS) {
          entry.opening?.abort();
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
    let bestScore = OPENING_PIXELS;
    for (let i = 0; i < tile.fineEntries.length; i++) {
      const entry = tile.fineEntries[i]!;
      if (
        entry.resource === undefined &&
        entry.error === undefined &&
        entry.opening === undefined &&
        entry.score >= bestScore
      ) {
        bestScore = entry.score;
        tile.next = entry;
      }
    }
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
    const now = performance.now();
    const quota =
      tile.lastFineGroupMs !== undefined && now - tile.lastFineGroupMs <= BURST_RECOVERY_WINDOW_MS
        ? maximumMzttOpenGroup
        : INITIAL_OPEN_GROUP;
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
        if (!tile.destroyed && !this._closed && tile.visible && tile.next !== undefined) {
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
            } else {
              this._publishFineEntry(tile, item.entry, item.key, item.row, handle);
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
      this._publishFineEntry(tile, entry, key, row, handle);
    }
  }

  private _publishFineEntry(
    tile: MountedTile,
    entry: UnifiedFineEntry,
    key: string,
    row: PreparedRow,
    rootHandle: ResidentPageHandle
  ): void {
    const { directory, routing } = row;
    entry.retired = false;
    entry.key = key;
    entry.directory = directory;
    entry.routing = routing;
    entry.pages = new Array(directory.pages.length);
    entry.pagePriority = new Uint32Array(directory.pages.length);
    entry.wantedMask.fill(0);
    entry.usedMask.fill(0);
    entry.queuedPages.clear();
    entry.inflightPages.clear();

    const resource = this._scene.registerResource(directory);
    entry.resource = resource;
    this._recordPickSlots(0, rootHandle.clusterSlots);
    this._scene.setPageResidency(resource, 0, rootHandle.clusterSlots);
    entry.pages[0] = {
      handle: rootHandle,
      installedSerial: this._backend.frameSubmissionSerial,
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
    if (tile.modelId !== undefined) {
      this._styles.onPageResident(tile.modelId, true, entry.geometry, 0, rootHandle.clusterSlots);
    }

    this._activeFineEntries.add(entry);
    this._forceReselect = true;
    this._feedback.markDirty();
  }

  private _retireFineEntry(entry: UnifiedFineEntry): void {
    this._recentlyOutside.delete(entry);
    const key = entry.key;
    this._releaseFineGpu(entry, true);
    if (key !== undefined && this._resources.active) {
      void this._resources.requestNativeStream({ action: 'close', key }).promise.catch(() => {});
    }
    this._selectNextFineEntry(entry.tile);
    this._forceReselect = true;
    this._feedback.markDirty();
  }

  private _releaseFineGpu(entry: UnifiedFineEntry, restoreBoot: boolean): void {
    entry.retired = true;
    this._activeFineEntries.delete(entry);
    this._recentlyOutside.delete(entry);
    this._queuedDetailPages.delete(entry);
    entry.queuedPages.clear();
    entry.inflightPages.clear();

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

    for (let p = 0; p < entry.pages.length; p++) {
      const page = entry.pages[p];
      if (page !== undefined) {
        if (entry.tile.modelId !== undefined) {
          this._styles.onPageEvicted(entry.tile.modelId, true, entry.geometry, p);
        }
        this._clearPickSlots(page.handle.clusterSlots);
        this._pool.releasePage(page.handle, true);
        entry.pages[p] = undefined;
      }
    }

    if (entry.resource !== undefined) {
      this._scene.unregisterResource(entry.resource);
      entry.resource = undefined;
    }
    entry.key = undefined;
    entry.directory = undefined;
    entry.routing = undefined;
    entry.pages = [];
  }

  private _applyFeedback(submissionSerial: number): void {
    let hasQueued = false;
    for (const entry of this._activeFineEntries) {
      const dir = entry.directory;
      if (entry.retired || dir === undefined) {
        continue;
      }
      const pageCount = dir.pages.length;

      // Transitively close wantedMask over DAG dependencies.
      let changed = true;
      while (changed) {
        changed = false;
        for (let p = pageCount - 1; p >= 1; p--) {
          if ((entry.wantedMask[p >>> 5]! & (1 << (p & 31))) === 0) {
            continue;
          }
          for (const dep of dir.pages[p]!.dependencies) {
            if (dep >= 1) {
              const dWord = dep >>> 5;
              const dBit = (1 << (dep & 31)) >>> 0;
              if ((entry.wantedMask[dWord]! & dBit) === 0) {
                entry.wantedMask[dWord] = (entry.wantedMask[dWord]! | dBit) >>> 0;
                changed = true;
              }
            }
          }
        }
      }

      for (let p = 1; p < pageCount; p++) {
        const bit = (1 << (p & 31)) >>> 0;
        const wIdx = p >>> 5;
        const isWanted = (entry.wantedMask[wIdx]! & bit) !== 0;
        const isUsed = (entry.usedMask[wIdx]! & bit) !== 0;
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
          if (!entry.inflightPages.has(p)) {
            entry.queuedPages.add(p);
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
        this._styles.onPageEvicted(entry.tile.modelId, true, entry.geometry, pageIndex);
      }
      this._clearPickSlots(page.handle.clusterSlots);
      for (let i = 0; i < page.pinnedDeps.length; i++) {
        const dep = page.pinnedDeps[i]!;
        if (dep.handle.pinCount > 0) {
          this._pool.unpinPage(dep.handle);
        }
      }
      entry.pages[pageIndex] = undefined;
    }
    if (!entry.retired && entry.resource !== undefined) {
      this._scene.setPageResidency(entry.resource, pageIndex, undefined);
      this._forceReselect = true;
      this._feedback.markDirty();
    }
  }

  private _scheduleDetailFetches(): void {
    if (this._closed || this._queuedDetailPages.size === 0) {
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

  private _scheduleDetailDrain(): void {
    if (this._detailDrainScheduled || this._closed) {
      return;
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
      const maxBytesPerFrame =
        performance.now() < this._burstUntilMs ? BURST_DETAIL_BYTES_PER_FRAME : STEADY_DETAIL_BYTES_PER_FRAME;
      while (
        !this._closed &&
        this._readyDetailPages.length > 0 &&
        this._detailInstallsThisFrame < MAX_DETAIL_INSTALLS_PER_FRAME &&
        this._detailInstallMsThisFrame < MAX_DETAIL_INSTALL_MS_PER_FRAME &&
        (this._detailInstallBytesThisFrame === 0 || this._detailInstallBytesThisFrame < maxBytesPerFrame)
      ) {
        const picked: ReadyDetailItem[] = [];
        const usedEntries = new Set<UnifiedFineEntry>();
        const deferred: ReadyDetailItem[] = [];
        const wantEncoded = this._readyDetailPages[0]!.result.data.encoding !== undefined;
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
            this._detailInstallsThisFrame + picked.length < MAX_DETAIL_INSTALLS_PER_FRAME &&
            (isFirstOfFrame ||
              (this._detailInstallBytesThisFrame + subBytes + stepBytes <= maxBytesPerFrame &&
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
    const preparedItems: {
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

      for (let i = 0; i < picked.length; i++) {
        const item = picked[i]!;
        if (item.entry.retired || item.entry.directory === undefined) {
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
          for (const dep of pinnedDeps) {
            this._pool.unpinPage(dep.handle);
          }
          continue;
        }
        preparedItems.push({ item, rangeIndex: i, reserved, pinnedDeps });
      }

      if (preparedItems.length === 0) {
        return;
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
      const encoder = this._backend.createTextureWorkEncoder();
      tx = this._pool.encodeInstallBatch(encoder, installItems);
      this._backend.submitTextureWork(encoder);
      accepted = true;
    } finally {
      const handles = tx !== undefined ? tx.settle(accepted) : [];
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
            item.entry.pages[item.pageIndex] = {
              handle,
              installedSerial: this._backend.frameSubmissionSerial,
              initialPin: true,
              pinnedDeps,
              vertexStart: pageInfo.vertexBase,
              clusterStarts: _extractPageClusterVertexStarts(pageInfo),
            };
            this._recordPickSlots(item.pageIndex, handle.clusterSlots);
            this._scene.setPageResidency(item.entry.resource, item.pageIndex, handle.clusterSlots);
            if (item.entry.tile.modelId !== undefined) {
              this._styles.onPageResident(
                item.entry.tile.modelId,
                true,
                item.entry.geometry,
                item.pageIndex,
                handle.clusterSlots
              );
            }
            this._forceReselect = true;
            this._feedback.markDirty();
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
