import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import { encodePositionHighLow } from '../../../gpu/coordinates/encodePositionHighLow.js';
import type { MznMeshDirectoryView } from '../../../../shared/nanite/MznFormat.js';
import { writeModelProjection } from '../../model/writeModelProjection.js';
import { FreeSpanAllocator, SlotFreelist } from './FreeSpanAllocator.js';
import {
  NANITE_BINS_PER_BANK,
  NANITE_INSTANCE_CULL_WORDS,
  NANITE_INSTANCE_RECORD_WORDS,
  NANITE_PRIORITY_HASH_WORDS,
  NANITE_RESOURCE_RECORD_WORDS,
  NANITE_STATE_HEADER_WORDS,
} from './NaniteLimits.js';
import { GrowableWordBuffer, StaticSceneBuffer } from './NaniteSceneBuffers.js';
import { NaniteTransformUpdater } from './NaniteTransformUpdater.js';
import {
  analyzeMznDirectoryForRegistration,
  floatToHalfCeil,
  packMznResourceTables,
} from './NaniteHierarchyPacker.js';

export { floatToHalfCeil } from './NaniteHierarchyPacker.js';

const INITIAL_RESOURCE_SLOTS = 256;
const INITIAL_HIERARCHY_WORDS = 65_536;
const INITIAL_RESIDENCY_WORDS = 32_768;
const INITIAL_INSTANCE_SLOTS = 256;
const INITIAL_TRANSFORM_SLOTS = 64;
const INITIAL_STATE_SECTION_WORDS = 4096;

export interface NaniteResourceHandle {
  readonly resourceSlot: number;
  readonly pageCount: number;
  readonly nodeCount: number;
  readonly clusterCount: number;
}

export interface NaniteInstanceHandle {
  readonly instanceId: number;
  readonly resource: NaniteResourceHandle;
  readonly requestRelWord: number;
  readonly pageCount: number;
  readonly cullMode: 0 | 1 | 2;
}

export interface NaniteInstanceStyleState {
  readonly blend?: boolean;
  readonly alphaZero?: boolean;
  readonly mixedTranslucent?: boolean;
  readonly hasInstanceStyle?: boolean;
  readonly instStyleWordOffset?: number;
  readonly hasFeatureStyle?: boolean;
  readonly featureMapWordOffset?: number;
  readonly hasOutline?: boolean;
  readonly hasOutlineXray?: boolean;
  readonly hasFeatureTransform?: boolean;
  readonly hasExplodeTransform?: boolean;
  readonly hasDynNodeBounds?: boolean;
  readonly pbrMaterialSlot?: number;
}

export interface NaniteInstanceCreateOptions {
  readonly modelMatrix: ArrayLike<number>;
  readonly color?: readonly [number, number, number, number];
  readonly cullMode?: 0 | 1 | 2;
  readonly blend?: boolean;
  readonly visible?: boolean;
  readonly pbrMaterialSlot?: number;
  readonly yUp?: boolean;
}

export interface NaniteSceneFlushTransaction {
  settle(submitted: boolean): void;
}

export interface NaniteSceneTableDiagnostics {
  readonly resourceCount: number;
  readonly instanceCount: number;
  readonly activeInstanceCount: number;
  readonly transformCount: number;
  readonly transformCapacity: number;
  readonly requestHighWaterWords: number;
  readonly historyHighWaterWords: number;
  readonly maxHierarchyDepth: number;
  readonly residencyRevision: number;
  readonly bindingRevision: number;
}

interface InternalResource extends NaniteResourceHandle {
  readonly mznDirectory: MznMeshDirectoryView;
  readonly groupCount: number;
  readonly partCount: number;
  readonly levelCount: number;
  readonly rootCount: number;
  readonly hasStopDescent: boolean;
  readonly hierarchyOffset: number;
  readonly hierarchyWords: number;
  nodeCentroidOffset: number;
  nodeCentroidWords: number;
  dynBoundsSlotOffset: number;
  dynBoundsSlotCount: number;
  readonly residencyOffset: number;
  readonly residencyWords: number;
  readonly pageReadyWordRel: number;
  readonly pageReadyWords: number;
  readonly groupReadyWordRel: number;
  readonly groupReadyWords: number;
  readonly partCounterRel: number;
  readonly streamingLeafWordRel: number;
  readonly streamingLeafWords: number;
  readonly clusterSlotRel: number;
  readonly pageClusterBase: Uint32Array;
  readonly dependentGroups: readonly (readonly number[])[];
  readonly partBase: Uint32Array;
  readonly pageReady: Uint8Array;
  readonly missingCounts: Uint16Array;
  readonly groupsReady: Uint8Array;
  readonly partCounters: Int32Array;
  readonly streamingLeaf: Uint8Array;
  readonly clusterSlots: Uint32Array;
  readonly requestRelWord: number;
  readonly requestSpanWords: number;
  readonly instances: Set<InternalInstance>;
  alive: boolean;
}

interface TransformEntry {
  readonly slot: number;
  readonly key: string;
  readonly linear: Float64Array;
  references: number;
}

interface InternalInstance extends NaniteInstanceHandle {
  readonly owner: InternalResource;
  readonly anchorHigh: [number, number, number, number];
  readonly anchorLow: [number, number, number, number];
  readonly rotCols: [number, number, number, number, number, number, number, number, number];
  minScale: number;
  maxScale: number;
  transform: TransformEntry;
  readonly historyRelWord: number;
  readonly historySpanWords: number;
  readonly requestSpanWords: number;
  blend: boolean;
  alphaZero: boolean;
  mixedTranslucent: boolean;
  hasInstanceStyle: boolean;
  instStyleWordOffset: number;
  hasFeatureStyle: boolean;
  featureMapWordOffset: number;
  hasOutline: boolean;
  hasOutlineXray: boolean;
  hasFeatureTransform: boolean;
  hasExplodeTransform: boolean;
  hasDynNodeBounds: boolean;
  pbrMaterialSlot: number;
  readonly yUp: boolean;
  activeIndex: number;
  visible: boolean;
  alive: boolean;
}

interface StateClearItem {
  readonly section: 'request' | 'history';
  readonly relWord: number;
  readonly length: number;
}

interface StateMigration {
  readonly oldBacking: ManagedBufferBacking;
  readonly oldRequestBase: number;
  readonly oldRequestWords: number;
  readonly oldHistoryBank0Base: number;
  readonly oldHistoryBank1Base: number;
  readonly oldHistoryWords: number;
}

/**
 * Scene-wide flat GPU scene tables driving unified LOD culling and rasterization.
 * Owns exactly 7 persistent GPU buffer backings across all instances and resources.
 */
export class NaniteSceneTable {
  readonly maxBins: number;
  residencyRevision = 0;
  bindingRevision = 0;
  activeInstanceRevision = 0;
  requestBaseWord: number;
  historyBank0BaseWord: number;
  historyBank1BaseWord: number;

  private readonly _staticBuf: StaticSceneBuffer;
  private readonly _residencyBuf: GrowableWordBuffer;
  private readonly _instanceCullsBuf: GrowableWordBuffer;
  private readonly _instancesBuf: GrowableWordBuffer;
  private readonly _transformsBuf: GrowableWordBuffer;
  private readonly _linearTransformsBuf: GrowableWordBuffer;
  private _gpuTransformUpdater: NaniteTransformUpdater | undefined;
  private _selectionStateBacking: ManagedBufferBacking;
  private _selectionStateBuffer: GPUBuffer;
  private _dynNodeBoundsBacking: ManagedBufferBacking;
  private _dynNodeBoundsBuffer: GPUBuffer;
  private _dynNodeBoundsCapacitySlots = 2;
  private readonly _pendingDynBoundsRelease: ManagedBufferBacking[] = [];
  public dynNodeBoundsRevision = 0;

  private readonly _resourceFreelist = new SlotFreelist(INITIAL_RESOURCE_SLOTS);
  private readonly _hierarchyAlloc = new FreeSpanAllocator(INITIAL_HIERARCHY_WORDS);
  private readonly _dynNodeBoundsAlloc = new FreeSpanAllocator(64);
  private readonly _residencyAlloc = new FreeSpanAllocator(INITIAL_RESIDENCY_WORDS);
  private readonly _instanceFreelist = new SlotFreelist(INITIAL_INSTANCE_SLOTS);
  private readonly _transformFreelist = new SlotFreelist(INITIAL_TRANSFORM_SLOTS);
  private readonly _requestAlloc = new FreeSpanAllocator(INITIAL_STATE_SECTION_WORDS);
  private readonly _historyAlloc = new FreeSpanAllocator(INITIAL_STATE_SECTION_WORDS);

  private readonly _resources: (InternalResource | undefined)[] = [];
  private readonly _instances: (InternalInstance | undefined)[] = [];
  private readonly _activeInstances: InternalInstance[] = [];
  private readonly _transforms: (TransformEntry | undefined)[] = [];
  private readonly _transformBuckets = new Map<string, number[]>();
  private _transformStride = INITIAL_TRANSFORM_SLOTS;
  private _gpuExplodeTransformBase = 0;
  private _gpuExplodeTransformCount = 0;
  private _instanceDataWriteSerial = 0;
  private _maxHierarchyDepth = 0;
  private _activeRootCount = 0;
  private _stopDescentResourceCount = 0;
  private readonly _tempProj = new Float64Array(16);
  private _lastCurrentView: Float64Array | undefined;
  private _lastPrevView: Float64Array | undefined;
  private _lastHzbView: Float64Array | undefined;
  private _currentViewDirty = false;
  private _prevViewDirty = false;
  private _hzbViewDirty = false;

  private _pendingMigration: StateMigration | undefined;
  private _pendingDynBoundsCopy:
    | { readonly oldBacking: ManagedBufferBacking; readonly bytes: number }
    | undefined;
  private _pendingStaticRelease: ManagedBufferBacking | undefined;
  private readonly _pendingWordBufReleases: ManagedBufferBacking[] = [];
  private readonly _inFlightWordBufReleases = new Set<ManagedBufferBacking>();
  private _pendingStateClears: StateClearItem[] = [];
  private _destroyed = false;

  private constructor(
    readonly backend: WebGPUBackend,
    private readonly _manager: GpuBufferManager,
    maxBanks: number
  ) {
    this.maxBins = maxBanks * NANITE_BINS_PER_BANK;
    this.requestBaseWord = NANITE_STATE_HEADER_WORDS + NANITE_PRIORITY_HASH_WORDS;
    this.historyBank0BaseWord = this.requestBaseWord + this._requestAlloc.capacity;
    this.historyBank1BaseWord = this.historyBank0BaseWord + this._historyAlloc.capacity;

    const bump = () => {
      this.bindingRevision++;
    };
    const storageCopyDst = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    let staticBuf: StaticSceneBuffer | undefined;
    let residencyBuf: GrowableWordBuffer | undefined;
    let instanceCullsBuf: GrowableWordBuffer | undefined;
    let instancesBuf: GrowableWordBuffer | undefined;
    let transformsBuf: GrowableWordBuffer | undefined;
    let linearTransformsBuf: GrowableWordBuffer | undefined;
    const limits = backend.device.limits;
    const maxStaticBindingBytes = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
    try {
      staticBuf = new StaticSceneBuffer(
        _manager,
        INITIAL_RESOURCE_SLOTS * NANITE_RESOURCE_RECORD_WORDS,
        INITIAL_HIERARCHY_WORDS,
        storageCopyDst,
        maxStaticBindingBytes,
        bump
      );
      residencyBuf = new GrowableWordBuffer(
        _manager,
        'nanite scene residency',
        INITIAL_RESIDENCY_WORDS,
        storageCopyDst,
        bump
      );
      instanceCullsBuf = new GrowableWordBuffer(
        _manager,
        'nanite scene instance culls',
        INITIAL_INSTANCE_SLOTS * NANITE_INSTANCE_CULL_WORDS,
        storageCopyDst,
        bump
      );
      instancesBuf = new GrowableWordBuffer(
        _manager,
        'nanite scene instances',
        INITIAL_INSTANCE_SLOTS * NANITE_INSTANCE_RECORD_WORDS,
        storageCopyDst,
        bump
      );
      transformsBuf = new GrowableWordBuffer(
        _manager,
        'nanite scene transforms',
        INITIAL_TRANSFORM_SLOTS * 48,
        storageCopyDst,
        bump
      );
      linearTransformsBuf = new GrowableWordBuffer(
        _manager,
        'nanite scene linear transforms',
        INITIAL_TRANSFORM_SLOTS * 12,
        storageCopyDst,
        bump
      );
      this._selectionStateBacking = this._createSelectionStateBacking(
        this.historyBank1BaseWord + this._historyAlloc.capacity
      );
      this._selectionStateBuffer = this._selectionStateBacking.resource.resource!;
      this._dynNodeBoundsBacking = this._createDynNodeBoundsBacking(this._dynNodeBoundsCapacitySlots);
      this._dynNodeBoundsBuffer = this._dynNodeBoundsBacking.resource.resource!;
      this._staticBuf = staticBuf;
      this._residencyBuf = residencyBuf;
      this._instanceCullsBuf = instanceCullsBuf;
      this._instancesBuf = instancesBuf;
      this._transformsBuf = transformsBuf;
      this._linearTransformsBuf = linearTransformsBuf;
    } catch (error) {
      linearTransformsBuf?.destroy();
      transformsBuf?.destroy();
      instancesBuf?.destroy();
      instanceCullsBuf?.destroy();
      residencyBuf?.destroy();
      staticBuf?.destroy();
      throw error;
    }
  }

  static create(backend: WebGPUBackend, options: { readonly maxBanks: number }): NaniteSceneTable {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteSceneTable requires an initialized Backend buffer manager.');
    }
    if (!Number.isInteger(options.maxBanks) || options.maxBanks < 1 || options.maxBanks > 255) {
      throw new RangeError('NaniteSceneTable maxBanks must be an integer in 1..255.');
    }
    return new NaniteSceneTable(backend, manager, options.maxBanks);
  }

  /**
   * Enable GPU Compute 3-slice (`curr`/`prev`/`hzb`) transform updates so camera motion requires
   * zero CPU matrix loops and zero transform-table PCIe uploads on 10k–100k+ instance scenes.
   */
  async initGpuTransformUpdater(): Promise<void> {
    this._requireAlive();
    if (this._gpuTransformUpdater !== undefined) {
      return;
    }
    const updater = await NaniteTransformUpdater.create(this.backend);
    if (this._destroyed) {
      updater.destroy();
      return;
    }
    this._gpuTransformUpdater = updater;
    this._currentViewDirty = true;
    this._prevViewDirty = true;
    this._hzbViewDirty = true;
  }

  get activeInstanceCount(): number {
    return this._activeInstances.length;
  }

  get activeRootCount(): number {
    return this._activeRootCount;
  }

  get hasStopDescent(): boolean {
    return this._stopDescentResourceCount > 0;
  }

  get resourceCount(): number {
    return this._resourceFreelist.usedCount;
  }

  get instanceCount(): number {
    return this._instanceFreelist.usedCount;
  }

  get requestHighWaterWords(): number {
    return this._requestAlloc.highWater;
  }

  get historyHighWaterWords(): number {
    return this._historyAlloc.highWater;
  }

  get transformStride(): number {
    return this._transformStride;
  }

  get staticSceneBuffer(): GPUBuffer {
    return this._staticBuf.buffer;
  }

  get hierarchyBaseWord(): number {
    return this._staticBuf.hierarchyBaseWord;
  }

  get maxHierarchyDepth(): number {
    return this._maxHierarchyDepth;
  }

  /** Conservative local-space maximum distance from the origin across the resource's tight AABB (0 if unknown). */
  getResourceLocalMaxRadius(handle: NaniteResourceHandle): number {
    const res = this._resources[handle.resourceSlot];
    if (res === undefined || !res.alive) {
      return 0;
    }
    const rBase = res.resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
    const rf = this._staticBuf.resources.floats;
    const minX = rf[rBase + 16]!;
    const minY = rf[rBase + 17]!;
    const minZ = rf[rBase + 18]!;
    const maxX = rf[rBase + 19]!;
    const maxY = rf[rBase + 20]!;
    const maxZ = rf[rBase + 21]!;
    if (!(minX <= maxX && minY <= maxY && minZ <= maxZ)) {
      return 0;
    }
    const ax = Math.max(Math.abs(minX), Math.abs(maxX));
    const ay = Math.max(Math.abs(minY), Math.abs(maxY));
    const az = Math.max(Math.abs(minZ), Math.abs(maxZ));
    return Math.hypot(ax, ay, az);
  }

  get residencyBuffer(): GPUBuffer {
    return this._residencyBuf.buffer;
  }

  get instanceCullsBuffer(): GPUBuffer {
    return this._instanceCullsBuf.buffer;
  }

  get instancesBuffer(): GPUBuffer {
    return this._instancesBuf.buffer;
  }

  get transformsBuffer(): GPUBuffer {
    return this._transformsBuf.buffer;
  }

  get linearTransformsBuffer(): GPUBuffer {
    return this._linearTransformsBuf.buffer;
  }

  get gpuExplodeTransformBase(): number {
    return this._gpuExplodeTransformBase;
  }

  get instanceDataWriteSerial(): number {
    return this._instanceDataWriteSerial;
  }

  /** Return tight local-space AABB center of a registered resource (`[0,0,0]` if degenerate). */
  getResourceLocalCenter(handle: NaniteResourceHandle): readonly [number, number, number] {
    const res = this._resources[handle.resourceSlot];
    if (res === undefined || !res.alive) {
      return [0, 0, 0];
    }
    const rBase = res.resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
    const rf = this._staticBuf.resources.floats;
    const minX = rf[rBase + 16]!;
    const minY = rf[rBase + 17]!;
    const minZ = rf[rBase + 18]!;
    const maxX = rf[rBase + 19]!;
    const maxY = rf[rBase + 20]!;
    const maxZ = rf[rBase + 21]!;
    if (!(minX <= maxX && minY <= maxY && minZ <= maxZ)) {
      return [0, 0, 0];
    }
    return [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
  }

  /** Return live active cull index for an instance (`-1` when currently hidden or stale). */
  getInstanceActiveIndex(handle: NaniteInstanceHandle): number {
    const inst = this._instances[handle.instanceId];
    if (inst === undefined || inst !== handle || !inst.alive) {
      return -1;
    }
    return inst.activeIndex;
  }

  /** Reserve or release the contiguous GPU-only transform tail span used by `NaniteInstanceExplodePass`. */
  setGpuExplodeTransformCount(count: number): void {
    this._requireAlive();
    const safeCount = Math.max(0, Math.floor(count));
    this._gpuExplodeTransformCount = safeCount;
    if (safeCount === 0) {
      this._gpuExplodeTransformBase = 0;
      this._currentViewDirty = true;
      this._prevViewDirty = true;
      this._hzbViewDirty = true;
      return;
    }
    if (this._gpuExplodeTransformBase < this._transforms.length) {
      this._gpuExplodeTransformBase = Math.ceil(this._transforms.length / 256) * 256 + 256;
    }
    this._ensureTransformStride(this._gpuExplodeTransformBase + safeCount);
    this._currentViewDirty = true;
    this._prevViewDirty = true;
    this._hzbViewDirty = true;
  }

  /** Re-upload pristine CPU static `instances` and `instanceCulls` tables after GPU explode disables. */
  restoreStaticInstanceBuffers(): void {
    this._requireAlive();
    const instWords = this._instanceFreelist.capacity * NANITE_INSTANCE_RECORD_WORDS;
    if (instWords > 0) {
      this._instancesBuf.markDirty(0, instWords);
    }
    const cullWords = this._activeInstances.length * NANITE_INSTANCE_CULL_WORDS;
    if (cullWords > 0) {
      this._instanceCullsBuf.markDirty(0, cullWords);
    }
    this._currentViewDirty = true;
    this._prevViewDirty = true;
    this._hzbViewDirty = true;
  }

  get selectionStateBuffer(): GPUBuffer {
    return this._selectionStateBuffer;
  }

  get dynNodeBoundsBuffer(): GPUBuffer {
    return this._dynNodeBoundsBuffer;
  }

  /** Relative hierarchy word offset of a resource's node-child table (for GPU dynamic bounds refit). */
  getResourceNodeBase(resource: NaniteResourceHandle): number {
    const res = this._requireLiveResource(resource);
    return res.hierarchyOffset;
  }

  /** Relative hierarchy word offset and count of a resource's real root node list (for GPU root bounds refit). */
  getResourceRootsInfo(resource: NaniteResourceHandle): {
    readonly rootsWordRel: number;
    readonly rootCount: number;
  } {
    const res = this._requireLiveResource(resource);
    const rBase = res.resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
    const resW = this._staticBuf.resources.words;
    return {
      rootsWordRel: resW[rBase + 7]!,
      rootCount: resW[rBase + 4]!,
    };
  }

  /**
   * Allocate (or reuse) a double-buffered GPU dynamic node-bounds span (12 f32 = 48 B per slot):
   * - `dynSlotBase + 0`: per-resource header (`[currParity, prevParity, nodeCount, ...]`)
   * - `dynSlotBase + 1 .. + nodeCount * 4`: double-buffered child node AABBs (`bank 0` & `bank 1`)
   * - `dynSlotBase + 1 + nodeCount * 4`: double-buffered resource root AABB (`bank 0` & `bank 1`)
   * Buffer growth performs a lossless GPU copy inside `flush(encoder)` so existing curr/prev banks stay intact.
   */
  allocateResourceDynNodeBounds(resource: NaniteResourceHandle): number {
    const res = this._requireLiveResource(resource);
    const neededSlots = res.nodeCount * 4 + 2;
    if (res.dynBoundsSlotOffset >= 0 && res.dynBoundsSlotCount === neededSlots) {
      return res.dynBoundsSlotOffset;
    }
    if (res.dynBoundsSlotOffset >= 0 && res.dynBoundsSlotCount > 0) {
      this._dynNodeBoundsAlloc.free(res.dynBoundsSlotOffset, res.dynBoundsSlotCount);
    }
    let slotOffset = this._dynNodeBoundsAlloc.allocate(neededSlots);
    while (slotOffset === -1) {
      this._dynNodeBoundsAlloc.grow(this._dynNodeBoundsAlloc.capacity * 2);
      slotOffset = this._dynNodeBoundsAlloc.allocate(neededSlots);
    }
    const requiredCap = Math.max(this._dynNodeBoundsAlloc.highWater, slotOffset + neededSlots);
    if (requiredCap > this._dynNodeBoundsCapacitySlots) {
      const oldCap = this._dynNodeBoundsCapacitySlots;
      const oldBacking = this._dynNodeBoundsBacking;
      let nextCap = Math.max(64, oldCap);
      while (nextCap < requiredCap) {
        nextCap *= 2;
      }
      const nextBacking = this._createDynNodeBoundsBacking(nextCap);
      if (this._pendingDynBoundsCopy === undefined) {
        this._pendingDynBoundsCopy = { oldBacking, bytes: oldCap * 12 * 4 };
      } else {
        this._pendingDynBoundsRelease.push(oldBacking);
      }
      this._dynNodeBoundsBacking = nextBacking;
      this._dynNodeBoundsBuffer = nextBacking.resource.resource!;
      this._dynNodeBoundsCapacitySlots = nextCap;
      this.dynNodeBoundsRevision++;
      this.bindingRevision++;
    }
    // Initialize header slot: currParity = 0, prevParity = INVALID (0xffffffff), nodeCount.
    const initHdr = new Uint32Array(12);
    initHdr[0] = 0;
    initHdr[1] = 0xffffffff;
    initHdr[2] = res.nodeCount >>> 0;
    this.backend.device.queue.writeBuffer(this._dynNodeBoundsBuffer, slotOffset * 48, initHdr);
    res.dynBoundsSlotOffset = slotOffset;
    res.dynBoundsSlotCount = neededSlots;
    return slotOffset;
  }

  /** Point ResourceRecord[15] (bit 31 set) to this resource's GPU-refitted dynamic node bounds span. */
  activateResourceDynNodeBounds(resource: NaniteResourceHandle): void {
    const res = this._requireLiveResource(resource);
    if (res.dynBoundsSlotOffset < 0) {
      throw new Error('Must call allocateResourceDynNodeBounds before activating dynamic node bounds.');
    }
    const rBase = res.resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
    const resW = this._staticBuf.resources.words;
    const tag = (res.dynBoundsSlotOffset | 0x80000000) >>> 0;
    if (resW[rBase + 15] !== tag) {
      resW[rBase + 15] = tag;
      this._staticBuf.markResourceDirty(rBase + 15, rBase + 16);
    }
  }

  /** Deactivate GPU dynamic node bounds on a resource, restoring Plan B static centroid tag (or 0). */
  deactivateResourceDynNodeBounds(resource: NaniteResourceHandle): void {
    const res = this._resources[resource.resourceSlot];
    if (res === undefined || !res.alive) {
      return;
    }
    const rBase = res.resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
    const resW = this._staticBuf.resources.words;
    const fallbackTag = res.nodeCentroidOffset >= 0 ? (res.nodeCentroidOffset + 1) >>> 0 : 0;
    if (resW[rBase + 15] !== fallbackTag) {
      resW[rBase + 15] = fallbackTag;
      this._staticBuf.markResourceDirty(rBase + 15, rBase + 16);
    }
  }

  get diagnostics(): NaniteSceneTableDiagnostics {
    return {
      resourceCount: this._resourceFreelist.usedCount,
      instanceCount: this._instanceFreelist.usedCount,
      activeInstanceCount: this._activeInstances.length,
      transformCount: this._transformFreelist.usedCount,
      transformCapacity: this._transformStride,
      requestHighWaterWords: this._requestAlloc.highWater,
      historyHighWaterWords: this._historyAlloc.highWater,
      maxHierarchyDepth: this._maxHierarchyDepth,
      residencyRevision: this.residencyRevision,
      bindingRevision: this.bindingRevision,
    };
  }

  /**
   * Pre-reserve scene table capacities before bulk-mounting a multi-mesh `MZN v1` model so
   * `StaticSceneBuffer` and `GrowableWordBuffer` grow at most once instead of doubling repeatedly.
   */
  reserveMznCapacity(
    addResources: number,
    addHierarchyWords: number,
    addResidencyWords: number,
    addInstances: number
  ): void {
    this._requireAlive();
    const needResSlots = this._resourceFreelist.usedCount + Math.max(0, addResources);
    if (needResSlots > this._resourceFreelist.capacity) {
      let nextCap = this._resourceFreelist.capacity;
      while (nextCap < needResSlots) {
        nextCap *= 2;
      }
      this._resourceFreelist.grow(nextCap);
    }

    const needHierWords = this._hierarchyAlloc.highWater + Math.max(0, addHierarchyWords);
    if (needHierWords > this._hierarchyAlloc.capacity) {
      let nextCap = this._hierarchyAlloc.capacity;
      while (nextCap < needHierWords) {
        nextCap *= 2;
      }
      this._hierarchyAlloc.grow(nextCap);
    }
    this._staticBuf.ensureCapacity(
      this._resourceFreelist.capacity * NANITE_RESOURCE_RECORD_WORDS,
      needHierWords,
      this._hierarchyAlloc.highWater
    );

    const needResidencyWords = this._residencyAlloc.highWater + Math.max(0, addResidencyWords);
    if (needResidencyWords > this._residencyAlloc.capacity) {
      const liveExtent = this._residencyAlloc.highWater;
      let nextCap = this._residencyAlloc.capacity;
      while (nextCap < needResidencyWords) {
        nextCap *= 2;
      }
      this._residencyAlloc.grow(nextCap);
      this._residencyBuf.ensureWords(this._residencyAlloc.capacity, liveExtent);
    }

    const needInstSlots = this._instanceFreelist.usedCount + Math.max(0, addInstances);
    if (needInstSlots > this._instanceFreelist.capacity) {
      let nextCap = this._instanceFreelist.capacity;
      while (nextCap < needInstSlots) {
        nextCap *= 2;
      }
      this._instanceFreelist.grow(nextCap);
      this._instancesBuf.ensureWords(
        nextCap * NANITE_INSTANCE_RECORD_WORDS,
        this._instanceFreelist.capacity * NANITE_INSTANCE_RECORD_WORDS
      );
      this._instanceCullsBuf.ensureWords(
        nextCap * NANITE_INSTANCE_CULL_WORDS,
        this._activeInstances.length * NANITE_INSTANCE_CULL_WORDS
      );
    }
  }

  /**
   * Register a zero-copy SI-meter `f32` `MZN v1` (`MZDR`) directory directly in shared scene tables
   * without legacy centimeter conversion, `binary16` error loss, or 64-page / 8192-cluster limits.
   */
  registerMznResource(directory: MznMeshDirectoryView): NaniteResourceHandle {
    this._requireAlive();
    const layout = analyzeMznDirectoryForRegistration(directory);

    let resourceSlot = this._resourceFreelist.allocateLowest();
    if (resourceSlot === -1) {
      const nextCap = this._resourceFreelist.capacity * 2;
      this._resourceFreelist.grow(nextCap);
      resourceSlot = this._resourceFreelist.allocateLowest();
    }

    let hierarchyOffset = this._hierarchyAlloc.allocate(layout.hierarchyWords);
    while (hierarchyOffset === -1) {
      this._hierarchyAlloc.grow(this._hierarchyAlloc.capacity * 2);
      hierarchyOffset = this._hierarchyAlloc.allocate(layout.hierarchyWords);
    }
    this._staticBuf.ensureCapacity(
      this._resourceFreelist.capacity * NANITE_RESOURCE_RECORD_WORDS,
      this._hierarchyAlloc.highWater,
      this._hierarchyAlloc.highWater
    );

    let residencyOffset = this._residencyAlloc.allocate(layout.residencyWords);
    while (residencyOffset === -1) {
      const liveExtent = this._residencyAlloc.highWater;
      this._residencyAlloc.grow(this._residencyAlloc.capacity * 2);
      this._residencyBuf.ensureWords(this._residencyAlloc.capacity, liveExtent);
      residencyOffset = this._residencyAlloc.allocate(layout.residencyWords);
    }
    this._residencyBuf.ensureWords(this._residencyAlloc.highWater, this._residencyAlloc.highWater);

    const { hasStopDescent } = packMznResourceTables(
      directory,
      layout,
      resourceSlot,
      hierarchyOffset,
      residencyOffset,
      this._staticBuf.hierarchy.words,
      this._staticBuf.hierarchy.floats,
      this._residencyBuf.words,
      this._staticBuf.resources.words,
      this._staticBuf.resources.floats
    );

    const rBase = resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
    this._staticBuf.markHierarchyDirty(hierarchyOffset, hierarchyOffset + layout.hierarchyWords);
    this._residencyBuf.markDirty(residencyOffset, residencyOffset + layout.residencyWords);
    this._staticBuf.markResourceDirty(rBase, rBase + NANITE_RESOURCE_RECORD_WORDS);

    if (layout.levelCount > this._maxHierarchyDepth) {
      this._maxHierarchyDepth = layout.levelCount;
    }
    if (hasStopDescent) {
      this._stopDescentResourceCount++;
    }

    const missingCounts = new Uint16Array(layout.groupCount);
    const gArr = directory.groups;
    for (let g = 0; g < layout.groupCount; g++) {
      missingCounts[g] = gArr[g * 6 + 1]!;
    }

    const requestSpanWords = Math.ceil((layout.pageCount * 2) / 32);
    const requestRelWord = this._allocateStateSpan('request', requestSpanWords);
    this._pendingStateClears.push({ section: 'request', relWord: requestRelWord, length: requestSpanWords });

    const record: InternalResource = {
      resourceSlot,
      pageCount: layout.pageCount,
      nodeCount: layout.nodeCount,
      clusterCount: layout.clusterCount,
      mznDirectory: directory,
      groupCount: layout.groupCount,
      partCount: layout.partCount,
      levelCount: layout.levelCount,
      rootCount: layout.rootsWords,
      hasStopDescent,
      hierarchyOffset,
      hierarchyWords: layout.hierarchyWords,
      nodeCentroidOffset: -1,
      nodeCentroidWords: 0,
      dynBoundsSlotOffset: -1,
      dynBoundsSlotCount: 0,
      residencyOffset,
      residencyWords: layout.residencyWords,
      pageReadyWordRel: 0,
      pageReadyWords: layout.pageReadyWords,
      groupReadyWordRel: layout.pageReadyWords,
      groupReadyWords: layout.groupReadyWords,
      partCounterRel: layout.pageReadyWords + layout.groupReadyWords,
      streamingLeafWordRel: layout.pageReadyWords + layout.groupReadyWords + layout.partCountersWords,
      streamingLeafWords: layout.streamingLeafWords,
      clusterSlotRel:
        layout.pageReadyWords + layout.groupReadyWords + layout.partCountersWords + layout.streamingLeafWords,
      pageClusterBase: layout.pageClusterBase,
      dependentGroups: layout.dependentGroups,
      partBase: layout.partBase,
      pageReady: new Uint8Array(layout.pageCount),
      missingCounts,
      groupsReady: new Uint8Array(layout.groupCount),
      partCounters: layout.partCounters,
      streamingLeaf: layout.streamingLeaf,
      clusterSlots: new Uint32Array(layout.clusterCount).fill(0xffffffff),
      requestRelWord,
      requestSpanWords,
      instances: new Set(),
      alive: true,
    };
    this._resources[resourceSlot] = record;
    this.residencyRevision++;
    return record;
  }

  /**
   * Update page residency and physical cluster slots in O(pageClusters + dependentGroups).
   * Passing `clusterSlots === undefined` marks eviction and clears historyFlag for owning instances.
   */
  setPageResidency(
    resource: NaniteResourceHandle,
    pageIndex: number,
    clusterSlots: Uint32Array | undefined
  ): void {
    const res = this._requireLiveResource(resource);
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= res.pageCount) {
      throw new RangeError('Page index out of bounds for resource.');
    }
    const cStart = res.pageClusterBase[pageIndex]!;
    const cEnd = res.pageClusterBase[pageIndex + 1]!;
    const expectedClusters = cEnd - cStart;
    if (clusterSlots !== undefined && clusterSlots.length !== expectedClusters) {
      throw new RangeError(
        `Page ${pageIndex} cluster slot count mismatch (${clusterSlots.length} !== ${expectedClusters}).`
      );
    }

    const rw = this._residencyBuf.words;
    const slotBase = res.residencyOffset + res.clusterSlotRel;
    if (clusterSlots !== undefined) {
      for (let i = 0; i < expectedClusters; i++) {
        const slot = clusterSlots[i]!;
        res.clusterSlots[cStart + i] = slot;
        rw[slotBase + cStart + i] = slot;
      }
    } else {
      for (let i = 0; i < expectedClusters; i++) {
        res.clusterSlots[cStart + i] = 0xffffffff;
        rw[slotBase + cStart + i] = 0xffffffff;
      }
    }
    this._residencyBuf.markDirty(slotBase + cStart, slotBase + cEnd);

    const ready = clusterSlots !== undefined;
    const readyVal = ready ? 1 : 0;
    if (res.pageReady[pageIndex] === readyVal) {
      if (clusterSlots !== undefined) {
        this.residencyRevision++;
      }
      return;
    }

    res.pageReady[pageIndex] = readyVal;
    const pageWord = res.residencyOffset + res.pageReadyWordRel + (pageIndex >>> 5);
    const pageBit = (1 << (pageIndex & 31)) >>> 0;
    rw[pageWord] = ready ? (rw[pageWord]! | pageBit) >>> 0 : (rw[pageWord]! & ~pageBit) >>> 0;
    this._residencyBuf.markDirty(pageWord, pageWord + 1);

    const leafBase = res.residencyOffset + res.streamingLeafWordRel;
    const partBase = res.residencyOffset + res.partCounterRel;
    const groupWordBase = res.residencyOffset + res.groupReadyWordRel;

    for (const g of res.dependentGroups[pageIndex] ?? []) {
      const nextMissing = res.missingCounts[g]! + (ready ? -1 : 1);
      res.missingCounts[g] = nextMissing;
      const complete = nextMissing === 0;
      const completeByte = complete ? 1 : 0;
      if (res.groupsReady[g] === completeByte) {
        continue;
      }
      res.groupsReady[g] = completeByte;
      const gWord = groupWordBase + (g >>> 5);
      const gBit = (1 << (g & 31)) >>> 0;
      rw[gWord] = complete ? (rw[gWord]! | gBit) >>> 0 : (rw[gWord]! & ~gBit) >>> 0;
      this._residencyBuf.markDirty(gWord, gWord + 1);

      const md = res.mznDirectory;
      const parOff = md.groups[g * 6 + 4]!;
      const parCnt = md.groups[g * 6 + 5]!;
      for (let pi = 0; pi < parCnt; pi++) {
        const pRow = (parOff + pi) * 4;
        const parentGroup = md.parents[pRow]!;
        const parentPart = md.parents[pRow + 1]!;
        const cOff = md.parents[pRow + 2]!;
        const cCnt = md.parents[pRow + 3]!;
        const pIdx = res.partBase[parentGroup]! + parentPart;
        const nextCounter = res.partCounters[pIdx]! + (complete ? -1 : 1);
        res.partCounters[pIdx] = nextCounter;
        rw[partBase + pIdx] = nextCounter >>> 0;
        this._residencyBuf.markDirty(partBase + pIdx, partBase + pIdx + 1);

        const partPage = md.parts[pIdx * 6]!;
        const parentPageClusterBase = res.pageClusterBase[partPage]!;
        const leafVal = complete ? 0 : 1;
        for (let ci = 0; ci < cCnt; ci++) {
          const clusterIdx = parentPageClusterBase + md.parentClusters[cOff + ci]!;
          res.streamingLeaf[clusterIdx] = leafVal;
          const lw = leafBase + (clusterIdx >>> 5);
          const lb = (1 << (clusterIdx & 31)) >>> 0;
          rw[lw] = complete ? (rw[lw]! & ~lb) >>> 0 : (rw[lw]! | lb) >>> 0;
          this._residencyBuf.markDirty(lw, lw + 1);
        }
      }
    }

    if (!ready) {
      for (const inst of res.instances) {
        this._pendingStateClears.push({
          section: 'history',
          relWord: inst.historyRelWord,
          length: inst.historySpanWords,
        });
      }
    }
    this.residencyRevision++;
  }

  unregisterResource(resource: NaniteResourceHandle): void {
    const res = this._requireLiveResource(resource);
    if (res.instances.size > 0) {
      throw new Error('Cannot unregister Nanite resource while live instances still reference it.');
    }
    res.alive = false;
    this._resources[res.resourceSlot] = undefined;
    this._hierarchyAlloc.free(res.hierarchyOffset, res.hierarchyWords);
    if (res.nodeCentroidOffset >= 0 && res.nodeCentroidWords > 0) {
      this._hierarchyAlloc.free(res.nodeCentroidOffset, res.nodeCentroidWords);
      res.nodeCentroidOffset = -1;
      res.nodeCentroidWords = 0;
    }
    if (res.dynBoundsSlotOffset >= 0 && res.dynBoundsSlotCount > 0) {
      this._dynNodeBoundsAlloc.free(res.dynBoundsSlotOffset, res.dynBoundsSlotCount);
      res.dynBoundsSlotOffset = -1;
      res.dynBoundsSlotCount = 0;
    }
    this._residencyAlloc.free(res.residencyOffset, res.residencyWords);
    this._requestAlloc.free(res.requestRelWord, res.requestSpanWords);
    this._resourceFreelist.free(res.resourceSlot);
    if (res.hasStopDescent) {
      this._stopDescentResourceCount--;
    }
    if (res.levelCount === this._maxHierarchyDepth) {
      let nextMax = 0;
      for (const item of this._resources) {
        if (item !== undefined && item.levelCount > nextMax) {
          nextMax = item.levelCount;
        }
      }
      this._maxHierarchyDepth = nextMax;
    }
  }

  /**
   * Attach Plan A per-geometry conservative max feature half-extents (local metres) into the
   * ResourceRecord's free words (rBase+22, rBase+23) without adding any GPU storage buffers.
   */
  setResourceExplodeGeomHalf(resource: NaniteResourceHandle, hx: number, hy: number, hz: number): void {
    const res = this._requireLiveResource(resource);
    const rBase = res.resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
    const resW = this._staticBuf.resources.words;
    const w22 = (floatToHalfCeil(hx) | (floatToHalfCeil(hy) << 16)) >>> 0;
    const w23 = (floatToHalfCeil(hz) | 0x00010000) >>> 0;
    if (resW[rBase + 22] === w22 && resW[rBase + 23] === w23) {
      return;
    }
    resW[rBase + 22] = w22;
    resW[rBase + 23] = w23;
    this._staticBuf.markResourceDirty(rBase + 22, rBase + 24);
  }

  /**
   * Attach Plan B per-node-child quantized centroid AABBs into staticScene.hierarchy and store
   * its relative offset (+1) in ResourceRecord free slot rBase+15 (zero new storage bindings).
   */
  setResourceNodeCentroidBounds(
    resource: NaniteResourceHandle,
    quantHeader: Float32Array,
    packedWords: Uint32Array
  ): void {
    const res = this._requireLiveResource(resource);
    const expectedWords = res.nodeCount * 4 * 3;
    if (quantHeader.length < 6 || packedWords.length < expectedWords) {
      throw new RangeError('Node centroid bounds payload is shorter than resource hierarchy child count.');
    }
    const totalWords = 6 + expectedWords;
    let offset = res.nodeCentroidOffset;
    if (offset < 0 || res.nodeCentroidWords !== totalWords) {
      if (offset >= 0 && res.nodeCentroidWords > 0) {
        this._hierarchyAlloc.free(offset, res.nodeCentroidWords);
      }
      offset = this._hierarchyAlloc.allocate(totalWords);
      while (offset === -1) {
        this._hierarchyAlloc.grow(this._hierarchyAlloc.capacity * 2);
        offset = this._hierarchyAlloc.allocate(totalWords);
      }
      this._staticBuf.ensureCapacity(
        this._resourceFreelist.capacity * NANITE_RESOURCE_RECORD_WORDS,
        this._hierarchyAlloc.highWater,
        this._hierarchyAlloc.highWater
      );
      res.nodeCentroidOffset = offset;
      res.nodeCentroidWords = totalWords;
    }
    const hf = this._staticBuf.hierarchy.floats;
    const hw = this._staticBuf.hierarchy.words;
    for (let i = 0; i < 6; i++) {
      hf[offset + i] = quantHeader[i]!;
    }
    hw.set(packedWords.subarray(0, expectedWords), offset + 6);
    this._staticBuf.markHierarchyDirty(offset, offset + totalWords);
    const rBase = res.resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
    const resW = this._staticBuf.resources.words;
    const tag = (offset + 1) >>> 0;
    if (resW[rBase + 15] !== tag) {
      resW[rBase + 15] = tag;
      this._staticBuf.markResourceDirty(rBase + 15, rBase + 16);
    }
  }

  /** Add an instance with non-sheared finite affine transform and allocate GPU state spans. */
  addInstance(resource: NaniteResourceHandle, options: NaniteInstanceCreateOptions): NaniteInstanceHandle {
    const res = this._requireLiveResource(resource);
    const m = options.modelMatrix;
    if (m.length < 16) {
      throw new RangeError('Instance modelMatrix must have 16 elements.');
    }
    for (let i = 0; i < 16; i++) {
      if (!Number.isFinite(m[i])) {
        throw new RangeError('Instance modelMatrix contains non-finite value.');
      }
    }
    const sx = Math.hypot(m[0]!, m[1]!, m[2]!);
    const sy = Math.hypot(m[4]!, m[5]!, m[6]!);
    const sz = Math.hypot(m[8]!, m[9]!, m[10]!);
    const minScale = Math.min(sx, sy, sz);
    const maxScale = Math.max(sx, sy, sz);
    if (!(minScale > 0) || !Number.isFinite(maxScale)) {
      throw new RangeError('Native instance requires nondegenerate finite model scale.');
    }
    // Tolerate float32 rotation serialization rounding (~1e-7..1e-6 in glTF/MZTT) while still rejecting genuine shear.
    const ORTHOGONALITY_TOLERANCE = 1e-4;
    for (const [a, b, scaleProd] of [
      [0, 4, sx * sy],
      [0, 8, sx * sz],
      [4, 8, sy * sz],
    ] as const) {
      if (
        Math.abs(m[a]! * m[b]! + m[a + 1]! * m[b + 1]! + m[a + 2]! * m[b + 2]!) >
        ORTHOGONALITY_TOLERANCE * scaleProd
      ) {
        throw new Error('Native static LOD does not support sheared model transforms.');
      }
    }

    const cullMode = options.cullMode ?? 0;
    if (cullMode !== 0 && cullMode !== 1 && cullMode !== 2) {
      throw new RangeError('Instance cullMode must be 0, 1, or 2.');
    }
    const color = options.color ?? [1, 1, 1, 1];
    const visible = options.visible !== false;

    const anchorHigh: [number, number, number, number] = [0, 0, 0, 0];
    const anchorLow: [number, number, number, number] = [0, 0, 0, 0];
    encodePositionHighLow(m[12]!, m[13]!, m[14]!, anchorHigh, anchorLow);

    let instanceId = this._instanceFreelist.allocateLowest();
    if (instanceId === -1) {
      const nextCap = this._instanceFreelist.capacity * 2;
      this._instanceFreelist.grow(nextCap);
      this._instancesBuf.ensureWords(
        nextCap * NANITE_INSTANCE_RECORD_WORDS,
        this._instanceFreelist.capacity * NANITE_INSTANCE_RECORD_WORDS
      );
      this._instanceCullsBuf.ensureWords(
        nextCap * NANITE_INSTANCE_CULL_WORDS,
        this._activeInstances.length * NANITE_INSTANCE_CULL_WORDS
      );
      instanceId = this._instanceFreelist.allocateLowest();
    }

    // Share the resource-level request bitspan across all instances of the same shared mesh
    // (GPU shaders use atomicOr; cuts request state memory & feedback scan by ~N_inst/N_mesh).
    const requestSpanWords = res.requestSpanWords;
    const requestRelWord = res.requestRelWord;
    const historySpanWords = Math.ceil(res.clusterCount / 32);
    const historyRelWord = this._allocateStateSpan('history', historySpanWords);

    this._pendingStateClears.push({ section: 'history', relWord: historyRelWord, length: historySpanWords });

    const linear = new Float64Array([
      m[0]!,
      m[1]!,
      m[2]!,
      0,
      m[4]!,
      m[5]!,
      m[6]!,
      0,
      m[8]!,
      m[9]!,
      m[10]!,
      0,
      0,
      0,
      0,
      1,
    ]);
    const transform = this._acquireTransform(linear);

    const instBase = instanceId * NANITE_INSTANCE_RECORD_WORDS;
    this._instancesBuf.ensureWords(
      instBase + NANITE_INSTANCE_RECORD_WORDS,
      this._instanceFreelist.capacity * NANITE_INSTANCE_RECORD_WORDS
    );
    const instF = this._instancesBuf.floats;
    const instW = this._instancesBuf.words;
    instF[instBase] = color[0];
    instF[instBase + 1] = color[1];
    instF[instBase + 2] = color[2];
    instF[instBase + 3] = color[3];
    instF[instBase + 4] = anchorHigh[0];
    instF[instBase + 5] = anchorHigh[1];
    instF[instBase + 6] = anchorHigh[2];
    instF[instBase + 7] = anchorHigh[3];
    instF[instBase + 8] = anchorLow[0];
    instF[instBase + 9] = anchorLow[1];
    instF[instBase + 10] = anchorLow[2];
    instF[instBase + 11] = anchorLow[3];
    const pbrMaterialSlot =
      options.pbrMaterialSlot !== undefined && options.pbrMaterialSlot >= 0
        ? options.pbrMaterialSlot & 0xffff
        : -1;
    const yUp = options.yUp === true;
    instW[instBase + 12] = transform.slot;
    instW[instBase + 13] = cullMode;
    instW[instBase + 14] =
      ((options.blend ? 1 : 0) |
        (pbrMaterialSlot >= 0 ? 128 | ((pbrMaterialSlot & 0xffff) << 16) : 0) |
        (yUp ? 256 : 0)) >>>
      0;
    instW[instBase + 15] = 0;
    this._instancesBuf.markDirty(instBase, instBase + NANITE_INSTANCE_RECORD_WORDS);

    const entry: InternalInstance = {
      instanceId,
      resource: res,
      owner: res,
      requestRelWord,
      pageCount: res.pageCount,
      cullMode,
      blend: options.blend === true,
      alphaZero: !(color[3]! > 0),
      mixedTranslucent: false,
      hasInstanceStyle: false,
      instStyleWordOffset: 0,
      hasFeatureStyle: false,
      featureMapWordOffset: 0,
      hasOutline: false,
      hasOutlineXray: false,
      hasFeatureTransform: false,
      hasExplodeTransform: false,
      hasDynNodeBounds: false,
      pbrMaterialSlot,
      yUp,
      anchorHigh,
      anchorLow,
      rotCols: [m[0]!, m[1]!, m[2]!, m[4]!, m[5]!, m[6]!, m[8]!, m[9]!, m[10]!],
      minScale,
      maxScale,
      transform,
      historyRelWord,
      historySpanWords,
      requestSpanWords,
      activeIndex: -1,
      visible,
      alive: true,
    };
    this._instances[instanceId] = entry;
    res.instances.add(entry);
    if (visible) {
      entry.activeIndex = this._activeInstances.length;
      this._activeInstances.push(entry);
      this._activeRootCount += res.rootCount;
      this._writeInstanceCullAt(entry.activeIndex, entry);
      this.activeInstanceRevision++;
    }
    return entry;
  }

  setInstanceVisible(instance: NaniteInstanceHandle, visible: boolean): void {
    const inst = this._requireLiveInstance(instance);
    if (inst.visible === visible) {
      return;
    }
    inst.visible = visible;
    this.activeInstanceRevision++;
    if (visible) {
      inst.activeIndex = this._activeInstances.length;
      this._activeInstances.push(inst);
      this._activeRootCount += inst.owner.rootCount;
      this._writeInstanceCullAt(inst.activeIndex, inst);
      this._pendingStateClears.push({
        section: 'history',
        relWord: inst.historyRelWord,
        length: inst.historySpanWords,
      });
    } else {
      this._swapRemoveActive(inst);
    }
  }

  setInstanceColor(instance: NaniteInstanceHandle, color: readonly [number, number, number, number]): void {
    const inst = this._requireLiveInstance(instance);
    const base = inst.instanceId * NANITE_INSTANCE_RECORD_WORDS;
    const f = this._instancesBuf.floats;
    f[base] = color[0];
    f[base + 1] = color[1];
    f[base + 2] = color[2];
    f[base + 3] = color[3];
    this._instancesBuf.markDirty(base, base + 4);
    const alphaZero = !(color[3]! > 0);
    if (inst.alphaZero !== alphaZero) {
      inst.alphaZero = alphaZero;
      if (inst.activeIndex !== -1) {
        this._writeInstanceCullAt(inst.activeIndex, inst);
      }
    }
  }

  /**
   * Atomically update per-instance style routing flags and arena offsets (blend, mixed OIT,
   * instance/feature style offsets, and outline/X-Ray flags) without recreating the instance.
   */
  setInstanceStyleState(instance: NaniteInstanceHandle, state: NaniteInstanceStyleState): void {
    const inst = this._requireLiveInstance(instance);
    let cullChanged = false;
    let recordChanged = false;
    let routeChanged = false;

    if (state.blend !== undefined && inst.blend !== state.blend) {
      inst.blend = state.blend;
      cullChanged = true;
      recordChanged = true;
      routeChanged = true;
    }
    if (state.alphaZero !== undefined && inst.alphaZero !== state.alphaZero) {
      inst.alphaZero = state.alphaZero;
      cullChanged = true;
      routeChanged = true;
    }
    if (state.mixedTranslucent !== undefined && inst.mixedTranslucent !== state.mixedTranslucent) {
      inst.mixedTranslucent = state.mixedTranslucent;
      cullChanged = true;
      recordChanged = true;
      routeChanged = true;
    }
    if (state.hasInstanceStyle !== undefined && inst.hasInstanceStyle !== state.hasInstanceStyle) {
      inst.hasInstanceStyle = state.hasInstanceStyle;
      recordChanged = true;
    }
    if (state.instStyleWordOffset !== undefined && inst.instStyleWordOffset !== state.instStyleWordOffset) {
      inst.instStyleWordOffset = state.instStyleWordOffset >>> 0;
      recordChanged = true;
    }
    if (state.hasFeatureStyle !== undefined && inst.hasFeatureStyle !== state.hasFeatureStyle) {
      inst.hasFeatureStyle = state.hasFeatureStyle;
      recordChanged = true;
    }
    if (
      state.featureMapWordOffset !== undefined &&
      inst.featureMapWordOffset !== state.featureMapWordOffset
    ) {
      inst.featureMapWordOffset = state.featureMapWordOffset >>> 0;
      cullChanged = true;
      recordChanged = true;
    }
    if (state.hasOutline !== undefined && inst.hasOutline !== state.hasOutline) {
      inst.hasOutline = state.hasOutline;
      cullChanged = true;
      recordChanged = true;
      routeChanged = true;
    }
    if (state.hasOutlineXray !== undefined && inst.hasOutlineXray !== state.hasOutlineXray) {
      inst.hasOutlineXray = state.hasOutlineXray;
      cullChanged = true;
      recordChanged = true;
      routeChanged = true;
    }
    if (state.hasFeatureTransform !== undefined && inst.hasFeatureTransform !== state.hasFeatureTransform) {
      inst.hasFeatureTransform = state.hasFeatureTransform;
      cullChanged = true;
      recordChanged = true;
      routeChanged = true;
    }
    if (state.hasExplodeTransform !== undefined && inst.hasExplodeTransform !== state.hasExplodeTransform) {
      inst.hasExplodeTransform = state.hasExplodeTransform;
      cullChanged = true;
      routeChanged = true;
    }
    if (state.hasDynNodeBounds !== undefined && inst.hasDynNodeBounds !== state.hasDynNodeBounds) {
      inst.hasDynNodeBounds = state.hasDynNodeBounds;
      cullChanged = true;
      routeChanged = true;
    }
    if (state.pbrMaterialSlot !== undefined) {
      const nextSlot = state.pbrMaterialSlot >= 0 ? state.pbrMaterialSlot & 0xffff : -1;
      if (inst.pbrMaterialSlot !== nextSlot) {
        inst.pbrMaterialSlot = nextSlot;
        recordChanged = true;
      }
    }

    if (recordChanged) {
      const base = inst.instanceId * NANITE_INSTANCE_RECORD_WORDS;
      const w = this._instancesBuf.words;
      w[base + 13] = ((inst.cullMode & 0x3) | ((inst.instStyleWordOffset << 2) >>> 0)) >>> 0;
      w[base + 14] =
        ((inst.blend ? 1 : 0) |
          (inst.hasInstanceStyle ? 2 : 0) |
          (inst.hasFeatureStyle ? 4 : 0) |
          (inst.mixedTranslucent ? 8 : 0) |
          (inst.hasOutline ? 16 : 0) |
          (inst.hasOutlineXray ? 32 : 0) |
          (inst.hasFeatureTransform ? 64 : 0) |
          (inst.pbrMaterialSlot >= 0 ? 128 | ((inst.pbrMaterialSlot & 0xffff) << 16) : 0) |
          (inst.yUp ? 256 : 0)) >>>
        0;
      w[base + 15] = inst.featureMapWordOffset >>> 0;
      this._instancesBuf.markDirty(base + 13, base + 16);
    }
    if (cullChanged && inst.activeIndex !== -1) {
      this._writeInstanceCullAt(inst.activeIndex, inst);
    }
    if (routeChanged) {
      this.activeInstanceRevision++;
    }
  }

  /**
   * Update an existing instance's world affine matrix in place (used for instance-scope explode,
   * dynamic placement, or manual transform overrides on shared instanced meshes).
   */
  setInstanceTransform(instance: NaniteInstanceHandle, modelMatrix: ArrayLike<number>): void {
    const inst = this._requireLiveInstance(instance);
    if (modelMatrix.length < 16) {
      throw new RangeError('Instance modelMatrix must have 16 elements.');
    }
    for (let i = 0; i < 16; i++) {
      if (!Number.isFinite(modelMatrix[i])) {
        throw new RangeError('Instance modelMatrix contains non-finite value.');
      }
    }
    const sx = Math.hypot(modelMatrix[0]!, modelMatrix[1]!, modelMatrix[2]!);
    const sy = Math.hypot(modelMatrix[4]!, modelMatrix[5]!, modelMatrix[6]!);
    const sz = Math.hypot(modelMatrix[8]!, modelMatrix[9]!, modelMatrix[10]!);
    const minScale = Math.min(sx, sy, sz);
    const maxScale = Math.max(sx, sy, sz);
    if (!(minScale > 0) || !Number.isFinite(maxScale)) {
      throw new RangeError('Native instance requires nondegenerate finite model scale.');
    }
    encodePositionHighLow(
      modelMatrix[12]!,
      modelMatrix[13]!,
      modelMatrix[14]!,
      inst.anchorHigh,
      inst.anchorLow
    );
    const sameLinear =
      inst.rotCols[0] === modelMatrix[0]! &&
      inst.rotCols[1] === modelMatrix[1]! &&
      inst.rotCols[2] === modelMatrix[2]! &&
      inst.rotCols[3] === modelMatrix[4]! &&
      inst.rotCols[4] === modelMatrix[5]! &&
      inst.rotCols[5] === modelMatrix[6]! &&
      inst.rotCols[6] === modelMatrix[8]! &&
      inst.rotCols[7] === modelMatrix[9]! &&
      inst.rotCols[8] === modelMatrix[10]!;

    const base = inst.instanceId * NANITE_INSTANCE_RECORD_WORDS;
    const f = this._instancesBuf.floats;
    const w = this._instancesBuf.words;
    f[base + 4] = inst.anchorHigh[0];
    f[base + 5] = inst.anchorHigh[1];
    f[base + 6] = inst.anchorHigh[2];
    f[base + 7] = inst.anchorHigh[3];
    f[base + 8] = inst.anchorLow[0];
    f[base + 9] = inst.anchorLow[1];
    f[base + 10] = inst.anchorLow[2];
    f[base + 11] = inst.anchorLow[3];

    if (!sameLinear) {
      inst.rotCols[0] = modelMatrix[0]!;
      inst.rotCols[1] = modelMatrix[1]!;
      inst.rotCols[2] = modelMatrix[2]!;
      inst.rotCols[3] = modelMatrix[4]!;
      inst.rotCols[4] = modelMatrix[5]!;
      inst.rotCols[5] = modelMatrix[6]!;
      inst.rotCols[6] = modelMatrix[8]!;
      inst.rotCols[7] = modelMatrix[9]!;
      inst.rotCols[8] = modelMatrix[10]!;
      inst.minScale = minScale;
      inst.maxScale = maxScale;

      const linear = new Float64Array([
        modelMatrix[0]!,
        modelMatrix[1]!,
        modelMatrix[2]!,
        0,
        modelMatrix[4]!,
        modelMatrix[5]!,
        modelMatrix[6]!,
        0,
        modelMatrix[8]!,
        modelMatrix[9]!,
        modelMatrix[10]!,
        0,
        0,
        0,
        0,
        1,
      ]);
      const oldTransform = inst.transform;
      const nextTransform = this._acquireTransform(linear);
      inst.transform = nextTransform;
      this._releaseTransform(oldTransform);
      w[base + 12] = nextTransform.slot;
      this._instancesBuf.markDirty(base + 4, base + 13);
    } else {
      this._instancesBuf.markDirty(base + 4, base + 12);
    }

    if (inst.activeIndex !== -1) {
      this._writeInstanceCullAt(inst.activeIndex, inst);
      this._pendingStateClears.push({
        section: 'history',
        relWord: inst.historyRelWord,
        length: inst.historySpanWords,
      });
      this.activeInstanceRevision++;
    }
  }

  removeInstance(instance: NaniteInstanceHandle): void {
    const inst = this._requireLiveInstance(instance);
    inst.alive = false;
    if (inst.activeIndex !== -1) {
      this._swapRemoveActive(inst);
      this.activeInstanceRevision++;
    }
    inst.owner.instances.delete(inst);
    this._releaseTransform(inst.transform);
    this._historyAlloc.free(inst.historyRelWord, inst.historySpanWords);
    this._instances[inst.instanceId] = undefined;
    this._instanceFreelist.free(inst.instanceId);
  }

  /**
   * Pre-multiply view-projection matrices into the shared transform table only when changed.
   */
  updateViewTransforms(
    currentRelativeViewProjection: ArrayLike<number>,
    previousRelativeViewProjection?: ArrayLike<number>
  ): void {
    this._requireAlive();
    const prevSrc = previousRelativeViewProjection ?? currentRelativeViewProjection;
    this.updateCurrentViewTransform(currentRelativeViewProjection);
    const samePrev = this._lastPrevView !== undefined && _equalMat16(this._lastPrevView, prevSrc);
    if (samePrev && !this._prevViewDirty) {
      return;
    }
    if (this._lastPrevView === undefined) {
      this._lastPrevView = new Float64Array(16);
    }
    for (let i = 0; i < 16; i++) {
      this._lastPrevView[i] = prevSrc[i]!;
    }
    if (this._gpuTransformUpdater !== undefined) {
      this._prevViewDirty = true;
      return;
    }
    const stride = this._transformStride;
    this._transformsBuf.ensureWords(stride * 48, stride * 48);
    const f = this._transformsBuf.floats;
    for (const entry of this._transforms) {
      if (entry === undefined) {
        continue;
      }
      writeModelProjection(this._lastPrevView, entry.linear, this._tempProj);
      f.set(this._tempProj, (stride + entry.slot) * 16);
    }
    if (this._transforms.length > 0) {
      this._transformsBuf.markDirty(stride * 16, stride * 32);
    }
    this._prevViewDirty = false;
  }

  /** Update only slice 0 (current jittered view) before flush(encoder). */
  updateCurrentViewTransform(currentRelativeViewProjection: ArrayLike<number>): void {
    this._requireAlive();
    const sameCurr =
      this._lastCurrentView !== undefined &&
      _equalMat16(this._lastCurrentView, currentRelativeViewProjection);
    if (sameCurr && !this._currentViewDirty) {
      return;
    }
    if (this._lastCurrentView === undefined) {
      this._lastCurrentView = new Float64Array(16);
    }
    for (let i = 0; i < 16; i++) {
      this._lastCurrentView[i] = currentRelativeViewProjection[i]!;
    }
    if (this._gpuTransformUpdater !== undefined) {
      this._currentViewDirty = true;
      return;
    }
    const stride = this._transformStride;
    this._transformsBuf.ensureWords(stride * 48, stride * 48);
    const f = this._transformsBuf.floats;
    for (const entry of this._transforms) {
      if (entry === undefined) {
        continue;
      }
      writeModelProjection(this._lastCurrentView, entry.linear, this._tempProj);
      f.set(this._tempProj, entry.slot * 16);
    }
    if (this._transforms.length > 0) {
      this._transformsBuf.markDirty(0, stride * 16);
    }
    this._currentViewDirty = false;
  }

  /**
   * Compute slice 1 (previous frame jittered view for TAA motion) directly on GPU when the
   * compute updater is active, using dynamic uniform slice 1 so it never races with flush().
   */
  encodePreviousViewTransform(
    encoder: GPUCommandEncoder,
    previousRelativeViewProjection: ArrayLike<number>
  ): void {
    this._requireAlive();
    const samePrev =
      this._lastPrevView !== undefined && _equalMat16(this._lastPrevView, previousRelativeViewProjection);
    if (samePrev && !this._prevViewDirty) {
      return;
    }
    if (this._lastPrevView === undefined) {
      this._lastPrevView = new Float64Array(16);
    }
    for (let i = 0; i < 16; i++) {
      this._lastPrevView[i] = previousRelativeViewProjection[i]!;
    }
    if (this._gpuTransformUpdater !== undefined) {
      const stride = this._transformStride;
      this._transformsBuf.ensureWords(stride * 48, 0);
      this._linearTransformsBuf.flush(this.backend.device.queue);
      const linOld = this._linearTransformsBuf.takePendingRelease();
      if (linOld !== undefined) {
        this._pendingWordBufReleases.push(linOld);
      }
      const totalSlots = this._activeTransformSlotCount();
      if (totalSlots > 0) {
        this._gpuTransformUpdater.encode(
          encoder,
          this._linearTransformsBuf.buffer,
          this._transformsBuf.buffer,
          stride,
          totalSlots,
          2,
          undefined,
          this._lastPrevView,
          undefined,
          1
        );
      }
      this._prevViewDirty = false;
      return;
    }
    this._prevViewDirty = true;
    this.updatePreviousViewTransformAndUpload(previousRelativeViewProjection);
  }

  /**
   * Update slice 1 (previous frame jittered view for TAA motion) after TemporalGeometry.beginFrame()
   * and upload dirty transform words immediately onto the queue before cluster drawing begins.
   */
  updatePreviousViewTransformAndUpload(previousRelativeViewProjection: ArrayLike<number>): void {
    this._requireAlive();
    const samePrev =
      this._lastPrevView !== undefined && _equalMat16(this._lastPrevView, previousRelativeViewProjection);
    if (!samePrev || this._prevViewDirty) {
      if (this._lastPrevView === undefined) {
        this._lastPrevView = new Float64Array(16);
      }
      for (let i = 0; i < 16; i++) {
        this._lastPrevView[i] = previousRelativeViewProjection[i]!;
      }
      const stride = this._transformStride;
      this._transformsBuf.ensureWords(stride * 48, stride * 48);
      const f = this._transformsBuf.floats;
      for (const entry of this._transforms) {
        if (entry === undefined) {
          continue;
        }
        writeModelProjection(this._lastPrevView, entry.linear, this._tempProj);
        f.set(this._tempProj, (stride + entry.slot) * 16);
      }
      if (this._transforms.length > 0) {
        this._transformsBuf.markDirty(stride * 16, stride * 32);
      }
      this._prevViewDirty = false;
    }
    this._transformsBuf.flush(this.backend.device.queue);
  }

  /** Record the jittered view-projection paired with the active NaniteHzbPyramid for next frame's slice 2. */
  commitHzbView(hzbRelativeViewProjection: ArrayLike<number>): void {
    this._requireAlive();
    if (this._lastHzbView !== undefined && _equalMat16(this._lastHzbView, hzbRelativeViewProjection)) {
      return;
    }
    if (this._lastHzbView === undefined) {
      this._lastHzbView = new Float64Array(16);
    }
    for (let i = 0; i < 16; i++) {
      this._lastHzbView[i] = hzbRelativeViewProjection[i]!;
    }
    this._hzbViewDirty = true;
  }

  /** Zero-allocation per-resource visitor used by NaniteFeedback when decoding page demand bits. */
  forEachLiveInstanceRequest(
    visitor: (handle: NaniteInstanceHandle, requestRelWord: number, pageCount: number) => void
  ): void {
    for (let r = 0; r < this._resources.length; r++) {
      const res = this._resources[r];
      if (res === undefined || !res.alive || res.instances.size === 0) {
        continue;
      }
      for (const inst of res.instances) {
        if (inst.activeIndex !== -1) {
          visitor(inst, res.requestRelWord, res.pageCount);
          break;
        }
      }
    }
  }

  /** Flush dirty CPU tables via queue.writeBuffer and encode GPU transform updates + state migrations/clears. */
  flush(
    encoder: GPUCommandEncoder,
    beforeTransformUpdate?: (encoder: GPUCommandEncoder) => boolean
  ): NaniteSceneFlushTransaction {
    this._requireAlive();
    const queue = this.backend.device.queue;
    const staticOld = this._staticBuf.flush(queue);
    if (staticOld !== undefined) {
      if (this._pendingStaticRelease !== undefined) {
        this._manager.releaseBacking(staticOld);
      } else {
        this._pendingStaticRelease = staticOld;
      }
    }
    this._residencyBuf.flush(queue);
    const cullWritten = this._instanceCullsBuf.flush(queue);
    const instWritten = this._instancesBuf.flush(queue);
    if (cullWritten || instWritten) {
      this._instanceDataWriteSerial++;
    }
    this._linearTransformsBuf.flush(queue);

    if (this._gpuTransformUpdater !== undefined) {
      const stride = this._transformStride;
      this._transformsBuf.ensureWords(stride * 48, 0);
      const instExplodeUpdated =
        beforeTransformUpdate !== undefined ? beforeTransformUpdate(encoder) : false;
      if (instExplodeUpdated) {
        this._currentViewDirty = true;
        this._prevViewDirty = true;
        this._hzbViewDirty = true;
      }
      let dirtyMask = 0;
      if (this._currentViewDirty && this._lastCurrentView !== undefined) {
        dirtyMask |= 1;
        this._currentViewDirty = false;
      }
      if (this._prevViewDirty && this._lastPrevView !== undefined) {
        dirtyMask |= 2;
        this._prevViewDirty = false;
      }
      if (this._hzbViewDirty && this._lastHzbView !== undefined) {
        dirtyMask |= 4;
        this._hzbViewDirty = false;
      }
      const totalSlots = this._activeTransformSlotCount();
      if (dirtyMask !== 0 && totalSlots > 0) {
        this._gpuTransformUpdater.encode(
          encoder,
          this._linearTransformsBuf.buffer,
          this._transformsBuf.buffer,
          stride,
          totalSlots,
          dirtyMask,
          this._lastCurrentView,
          this._lastPrevView,
          this._lastHzbView,
          0
        );
      }
    } else if (this._hzbViewDirty && this._lastHzbView !== undefined) {
      const stride = this._transformStride;
      this._transformsBuf.ensureWords(stride * 48, stride * 48);
      const f = this._transformsBuf.floats;
      for (const entry of this._transforms) {
        if (entry === undefined) {
          continue;
        }
        writeModelProjection(this._lastHzbView, entry.linear, this._tempProj);
        f.set(this._tempProj, (stride * 2 + entry.slot) * 16);
      }
      if (this._transforms.length > 0) {
        this._transformsBuf.markDirty(stride * 32, stride * 48);
      }
      this._hzbViewDirty = false;
    }
    this._transformsBuf.flush(queue);
    const wordReleases = this._pendingWordBufReleases.splice(0);
    const resOld = this._residencyBuf.takePendingRelease();
    if (resOld !== undefined) {
      wordReleases.push(resOld);
    }
    const cullOld = this._instanceCullsBuf.takePendingRelease();
    if (cullOld !== undefined) {
      wordReleases.push(cullOld);
    }
    const instOld = this._instancesBuf.takePendingRelease();
    if (instOld !== undefined) {
      wordReleases.push(instOld);
    }
    const xformOld = this._transformsBuf.takePendingRelease();
    if (xformOld !== undefined) {
      wordReleases.push(xformOld);
    }
    const linOld = this._linearTransformsBuf.takePendingRelease();
    if (linOld !== undefined) {
      wordReleases.push(linOld);
    }
    for (const b of wordReleases) {
      this._inFlightWordBufReleases.add(b);
    }

    const dynCopy = this._pendingDynBoundsCopy;
    this._pendingDynBoundsCopy = undefined;
    if (dynCopy !== undefined) {
      const oldDynBuf = dynCopy.oldBacking.resource.resource;
      if (oldDynBuf !== undefined && dynCopy.bytes > 0) {
        encoder.copyBufferToBuffer(oldDynBuf, 0, this._dynNodeBoundsBuffer, 0, dynCopy.bytes);
      }
      this._pendingDynBoundsRelease.push(dynCopy.oldBacking);
    }

    const migration = this._pendingMigration;
    this._pendingMigration = undefined;
    if (migration !== undefined) {
      const oldBuf = migration.oldBacking.resource.resource;
      if (oldBuf !== undefined) {
        if (migration.oldRequestWords > 0) {
          encoder.copyBufferToBuffer(
            oldBuf,
            migration.oldRequestBase * 4,
            this._selectionStateBuffer,
            this.requestBaseWord * 4,
            migration.oldRequestWords * 4
          );
        }
        if (migration.oldHistoryWords > 0) {
          encoder.copyBufferToBuffer(
            oldBuf,
            migration.oldHistoryBank0Base * 4,
            this._selectionStateBuffer,
            this.historyBank0BaseWord * 4,
            migration.oldHistoryWords * 4
          );
          encoder.copyBufferToBuffer(
            oldBuf,
            migration.oldHistoryBank1Base * 4,
            this._selectionStateBuffer,
            this.historyBank1BaseWord * 4,
            migration.oldHistoryWords * 4
          );
        }
      }
    }

    const clears = this._pendingStateClears;
    this._pendingStateClears = [];
    for (let i = 0; i < clears.length; i++) {
      const item = clears[i]!;
      if (item.section === 'request') {
        encoder.clearBuffer(
          this._selectionStateBuffer,
          (this.requestBaseWord + item.relWord) * 4,
          item.length * 4
        );
      } else {
        encoder.clearBuffer(
          this._selectionStateBuffer,
          (this.historyBank0BaseWord + item.relWord) * 4,
          item.length * 4
        );
        encoder.clearBuffer(
          this._selectionStateBuffer,
          (this.historyBank1BaseWord + item.relWord) * 4,
          item.length * 4
        );
      }
    }

    const staticRelease = this._pendingStaticRelease;
    this._pendingStaticRelease = undefined;
    const dynReleases = this._pendingDynBoundsRelease.splice(0);
    let settled = false;
    return {
      settle: (submitted: boolean): void => {
        if (settled) {
          throw new Error('NaniteSceneFlushTransaction already settled.');
        }
        settled = true;
        for (const b of wordReleases) {
          this._inFlightWordBufReleases.delete(b);
        }
        if (this._destroyed) {
          return;
        }
        if (!submitted) {
          if (migration !== undefined && this._pendingMigration === undefined) {
            this._pendingMigration = migration;
          }
          if (staticRelease !== undefined) {
            if (this._pendingStaticRelease === undefined) {
              this._pendingStaticRelease = staticRelease;
            } else {
              this._staticBuf.restorePendingRelease(staticRelease);
            }
          }
          for (const b of wordReleases) {
            this._pendingWordBufReleases.push(b);
          }
          for (const b of dynReleases) {
            this._pendingDynBoundsRelease.push(b);
          }
          if (clears.length > 0) {
            this._pendingStateClears = clears.concat(this._pendingStateClears);
          }
          return;
        }
        if (migration !== undefined) {
          this._manager.releaseBacking(migration.oldBacking);
        }
        if (staticRelease !== undefined) {
          this._manager.releaseBacking(staticRelease);
        }
        for (const b of wordReleases) {
          this._manager.releaseBacking(b);
        }
        for (const b of dynReleases) {
          this._manager.releaseBacking(b);
        }
      },
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._staticBuf.destroy();
    this._residencyBuf.destroy();
    this._instanceCullsBuf.destroy();
    this._instancesBuf.destroy();
    this._transformsBuf.destroy();
    this._linearTransformsBuf.destroy();
    this._gpuTransformUpdater?.destroy();
    this._gpuTransformUpdater = undefined;
    this._manager.releaseBacking(this._selectionStateBacking);
    this._manager.releaseBacking(this._dynNodeBoundsBacking);
    for (const b of this._pendingDynBoundsRelease) {
      this._manager.releaseBacking(b);
    }
    this._pendingDynBoundsRelease.length = 0;
    if (this._pendingMigration !== undefined) {
      this._manager.releaseBacking(this._pendingMigration.oldBacking);
      this._pendingMigration = undefined;
    }
    if (this._pendingStaticRelease !== undefined) {
      this._manager.releaseBacking(this._pendingStaticRelease);
      this._pendingStaticRelease = undefined;
    }
    for (const b of this._pendingWordBufReleases) {
      this._manager.releaseBacking(b);
    }
    this._pendingWordBufReleases.length = 0;
    for (const b of this._inFlightWordBufReleases) {
      this._manager.releaseBacking(b);
    }
    this._inFlightWordBufReleases.clear();
    this._pendingStateClears.length = 0;
    this._transformBuckets.clear();
  }

  private _requireAlive(): void {
    if (this._destroyed) {
      throw new Error('NaniteSceneTable is destroyed.');
    }
  }

  private _requireLiveResource(handle: NaniteResourceHandle): InternalResource {
    this._requireAlive();
    const res = this._resources[handle.resourceSlot];
    if (res === undefined || res !== handle || !res.alive) {
      throw new Error('Stale or foreign NaniteResourceHandle.');
    }
    return res;
  }

  private _requireLiveInstance(handle: NaniteInstanceHandle): InternalInstance {
    this._requireAlive();
    const inst = this._instances[handle.instanceId];
    if (inst === undefined || inst !== handle || !inst.alive) {
      throw new Error('Stale or foreign NaniteInstanceHandle.');
    }
    return inst;
  }

  private _writeInstanceCullAt(activeIdx: number, inst: InternalInstance): void {
    const base = activeIdx * NANITE_INSTANCE_CULL_WORDS;
    this._instanceCullsBuf.ensureWords(
      base + NANITE_INSTANCE_CULL_WORDS,
      this._activeInstances.length * NANITE_INSTANCE_CULL_WORDS
    );
    const f = this._instanceCullsBuf.floats;
    const w = this._instanceCullsBuf.words;
    f[base] = inst.anchorHigh[0];
    f[base + 1] = inst.anchorHigh[1];
    f[base + 2] = inst.anchorHigh[2];
    f[base + 3] = inst.maxScale;
    f[base + 4] = inst.anchorLow[0];
    f[base + 5] = inst.anchorLow[1];
    f[base + 6] = inst.anchorLow[2];
    f[base + 7] = inst.minScale;
    f[base + 8] = inst.rotCols[0];
    f[base + 9] = inst.rotCols[1];
    f[base + 10] = inst.rotCols[2];
    w[base + 11] = inst.resource.resourceSlot >>> 0;
    f[base + 12] = inst.rotCols[3];
    f[base + 13] = inst.rotCols[4];
    f[base + 14] = inst.rotCols[5];
    w[base + 15] = inst.requestRelWord >>> 0;
    f[base + 16] = inst.rotCols[6];
    f[base + 17] = inst.rotCols[7];
    f[base + 18] = inst.rotCols[8];
    w[base + 19] = inst.historyRelWord >>> 0;
    w[base + 20] = inst.instanceId >>> 0;
    w[base + 21] = inst.transform.slot >>> 0;
    w[base + 22] =
      ((inst.cullMode & 0x3) |
        (inst.blend ? 4 : 0) |
        (inst.alphaZero ? 8 : 0) |
        (inst.mixedTranslucent ? 16 : 0) |
        (inst.hasOutline ? 32 : 0) |
        (inst.hasOutlineXray ? 64 : 0) |
        (inst.hasFeatureTransform ? 128 : 0) |
        (inst.hasExplodeTransform ? 256 : 0) |
        (inst.hasDynNodeBounds ? 512 : 0)) >>>
      0;
    w[base + 23] = inst.featureMapWordOffset >>> 0;
    this._instanceCullsBuf.markDirty(base, base + NANITE_INSTANCE_CULL_WORDS);
  }

  private _swapRemoveActive(inst: InternalInstance): void {
    const idx = inst.activeIndex;
    const lastIdx = this._activeInstances.length - 1;
    if (idx !== lastIdx) {
      const moved = this._activeInstances[lastIdx]!;
      this._activeInstances[idx] = moved;
      moved.activeIndex = idx;
      this._writeInstanceCullAt(idx, moved);
    }
    this._activeInstances.pop();
    this._activeRootCount -= inst.owner.rootCount;
    inst.activeIndex = -1;
  }

  private _acquireTransform(linear: Float64Array): TransformEntry {
    const key = _linearTransformKey(linear);
    const bucket = this._transformBuckets.get(key);
    if (bucket !== undefined) {
      for (let i = 0; i < bucket.length; i++) {
        const existing = this._transforms[bucket[i]!];
        if (existing === undefined) {
          continue;
        }
        if (
          existing.linear[0] === linear[0] &&
          existing.linear[1] === linear[1] &&
          existing.linear[2] === linear[2] &&
          existing.linear[4] === linear[4] &&
          existing.linear[5] === linear[5] &&
          existing.linear[6] === linear[6] &&
          existing.linear[8] === linear[8] &&
          existing.linear[9] === linear[9] &&
          existing.linear[10] === linear[10]
        ) {
          existing.references++;
          return existing;
        }
      }
    }

    let slot = this._transformFreelist.allocateLowest();
    if (slot === -1) {
      this._ensureTransformStride(this._transformStride * 2);
      slot = this._transformFreelist.allocateLowest();
    }
    if (this._gpuExplodeTransformCount > 0 && slot >= this._gpuExplodeTransformBase) {
      this._gpuExplodeTransformBase = Math.ceil((slot + 1) / 256) * 256 + 256;
      this._ensureTransformStride(this._gpuExplodeTransformBase + this._gpuExplodeTransformCount);
    }

    const entry: TransformEntry = { slot, key, linear, references: 1 };
    while (this._transforms.length <= slot) {
      this._transforms.push(undefined);
    }
    this._transforms[slot] = entry;
    if (bucket !== undefined) {
      bucket.push(slot);
    } else {
      this._transformBuckets.set(key, [slot]);
    }
    const lf = this._linearTransformsBuf.floats;
    const lb = slot * 12;
    lf[lb] = linear[0]!;
    lf[lb + 1] = linear[1]!;
    lf[lb + 2] = linear[2]!;
    lf[lb + 3] = 0;
    lf[lb + 4] = linear[4]!;
    lf[lb + 5] = linear[5]!;
    lf[lb + 6] = linear[6]!;
    lf[lb + 7] = 0;
    lf[lb + 8] = linear[8]!;
    lf[lb + 9] = linear[9]!;
    lf[lb + 10] = linear[10]!;
    lf[lb + 11] = 0;
    this._linearTransformsBuf.markDirty(lb, lb + 12);

    if (this._gpuTransformUpdater !== undefined) {
      this._currentViewDirty = true;
      this._prevViewDirty = true;
      this._hzbViewDirty = true;
      return entry;
    }

    const f = this._transformsBuf.floats;
    if (this._lastCurrentView !== undefined) {
      writeModelProjection(this._lastCurrentView, entry.linear, this._tempProj);
      f.set(this._tempProj, slot * 16);
      this._transformsBuf.markDirty(slot * 16, slot * 16 + 16);
    }
    if (this._lastPrevView !== undefined) {
      writeModelProjection(this._lastPrevView, entry.linear, this._tempProj);
      f.set(this._tempProj, (this._transformStride + slot) * 16);
      this._transformsBuf.markDirty(
        (this._transformStride + slot) * 16,
        (this._transformStride + slot) * 16 + 16
      );
    }
    if (this._lastHzbView !== undefined) {
      writeModelProjection(this._lastHzbView, entry.linear, this._tempProj);
      f.set(this._tempProj, (this._transformStride * 2 + slot) * 16);
      this._transformsBuf.markDirty(
        (this._transformStride * 2 + slot) * 16,
        (this._transformStride * 2 + slot) * 16 + 16
      );
    }
    return entry;
  }

  private _activeTransformSlotCount(): number {
    const explodeEnd =
      this._gpuExplodeTransformCount > 0
        ? this._gpuExplodeTransformBase + this._gpuExplodeTransformCount
        : 0;
    return Math.max(this._transforms.length, explodeEnd);
  }

  private _ensureTransformStride(neededSlots: number): void {
    if (neededSlots <= this._transformStride) {
      return;
    }
    const oldStride = this._transformStride;
    let newStride = oldStride;
    while (newStride < neededSlots) {
      newStride *= 2;
    }
    this._transformFreelist.grow(newStride);
    this._transformStride = newStride;
    this._linearTransformsBuf.ensureWords(newStride * 12, oldStride * 12);
    if (this._gpuTransformUpdater !== undefined) {
      this._transformsBuf.ensureWords(newStride * 48, 0);
    } else {
      this._transformsBuf.ensureWords(newStride * 48, oldStride * 48);
      if (this._transforms.length > 0) {
        const f = this._transformsBuf.floats;
        f.copyWithin(newStride * 32, oldStride * 32, oldStride * 48);
        f.copyWithin(newStride * 16, oldStride * 16, oldStride * 32);
        this._transformsBuf.markDirty(0, newStride * 48);
      }
    }
    this._currentViewDirty = true;
    this._prevViewDirty = true;
    this._hzbViewDirty = true;
  }

  private _releaseTransform(entry: TransformEntry): void {
    entry.references--;
    if (entry.references === 0) {
      this._transforms[entry.slot] = undefined;
      const bucket = this._transformBuckets.get(entry.key);
      if (bucket !== undefined) {
        const idx = bucket.indexOf(entry.slot);
        if (idx >= 0) {
          const last = bucket.length - 1;
          if (idx !== last) {
            bucket[idx] = bucket[last]!;
          }
          bucket.pop();
        }
        if (bucket.length === 0) {
          this._transformBuckets.delete(entry.key);
        }
      }
      this._transformFreelist.free(entry.slot);
    }
  }

  private _allocateStateSpan(section: 'request' | 'history', words: number): number {
    const alloc = section === 'request' ? this._requestAlloc : this._historyAlloc;
    let offset = alloc.allocate(words);
    if (offset !== -1) {
      return offset;
    }
    const oldBacking = this._selectionStateBacking;
    const oldRequestBase = this.requestBaseWord;
    const oldRequestWords = this._requestAlloc.highWater;
    const oldHistoryBank0Base = this.historyBank0BaseWord;
    const oldHistoryBank1Base = this.historyBank1BaseWord;
    const oldHistoryWords = this._historyAlloc.highWater;

    let nextCap = alloc.capacity * 2;
    while (nextCap - alloc.capacity < words) {
      nextCap *= 2;
    }
    alloc.grow(nextCap);
    this.requestBaseWord = NANITE_STATE_HEADER_WORDS + NANITE_PRIORITY_HASH_WORDS;
    this.historyBank0BaseWord = this.requestBaseWord + this._requestAlloc.capacity;
    this.historyBank1BaseWord = this.historyBank0BaseWord + this._historyAlloc.capacity;

    const totalWords = this.historyBank1BaseWord + this._historyAlloc.capacity;
    if (this._pendingMigration === undefined) {
      this._pendingMigration = {
        oldBacking,
        oldRequestBase,
        oldRequestWords,
        oldHistoryBank0Base,
        oldHistoryBank1Base,
        oldHistoryWords,
      };
    } else {
      this._manager.releaseBacking(oldBacking);
    }
    this._selectionStateBacking = this._createSelectionStateBacking(totalWords);
    this._selectionStateBuffer = this._selectionStateBacking.resource.resource!;
    this.bindingRevision++;

    offset = alloc.allocate(words);
    if (offset === -1) {
      throw new Error('Failed to allocate selection state span after growth.');
    }
    return offset;
  }

  private _createSelectionStateBacking(words: number): ManagedBufferBacking {
    const res = this._manager.tryCreateBacking({
      label: 'nanite scene selection state',
      size: words * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in res) {
      throw new RangeError(`NaniteSceneTable selectionState rejected: ${res.reason}`, { cause: res });
    }
    return res;
  }

  private _createDynNodeBoundsBacking(slotCapacity: number): ManagedBufferBacking {
    const bytes = Math.max(64, slotCapacity * 12 * 4);
    const res = this._manager.tryCreateBacking({
      label: 'nanite scene dyn node bounds (double-buffered)',
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    if ('reason' in res) {
      throw new RangeError(`NaniteSceneTable dynNodeBounds rejected: ${res.reason}`, { cause: res });
    }
    return res;
  }
}

function _linearTransformKey(linear: Float64Array): string {
  return `${linear[0]}|${linear[1]}|${linear[2]}|${linear[4]}|${linear[5]}|${linear[6]}|${linear[8]}|${linear[9]}|${linear[10]}`;
}

function _equalMat16(a: Float64Array, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}
