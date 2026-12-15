import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import { encodePositionHighLow } from '../../../gpu/coordinates/encodePositionHighLow.js';
import type { NativeGeometryData } from '../../../../shared/nanite/NativeGeometry.js';
import type { NativeLodDirectory, NativeLodGroup } from '../../../../shared/nanite/NativeLodDirectory.js';
import { nativeLodClusterStride } from '../../../../shared/nanite/NativeLodDirectory.js';
import { writeModelProjection } from '../../model/writeModelProjection.js';
import { readPackedClusterBoxes } from '../readPackedClusterBoxes.js';
import { FreeSpanAllocator, SlotFreelist } from './FreeSpanAllocator.js';
import {
  NANITE_BINS_PER_BANK,
  NANITE_CHILD_FLAG_STOP_DESCENT,
  NANITE_CLUSTER_LOD_WORDS,
  NANITE_INSTANCE_CULL_WORDS,
  NANITE_INSTANCE_RECORD_WORDS,
  NANITE_NODE_CHILD_WORDS,
  NANITE_PRIORITY_HASH_WORDS,
  NANITE_RESOURCE_RECORD_WORDS,
  NANITE_STATE_HEADER_WORDS,
} from './NaniteLimits.js';

const INITIAL_RESOURCE_SLOTS = 256;
const INITIAL_HIERARCHY_WORDS = 65_536;
const INITIAL_RESIDENCY_WORDS = 32_768;
const INITIAL_INSTANCE_SLOTS = 256;
const INITIAL_TRANSFORM_SLOTS = 64;
const INITIAL_STATE_SECTION_WORDS = 4096;

const binary16Table = new Float32Array(65536);
for (let i = 0; i < 65536; i++) {
  const e = (i >>> 10) & 31;
  const m = i & 1023;
  binary16Table[i] =
    ((i & 0x8000) !== 0 ? -1 : 1) *
    (e === 31 ? Infinity : e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15));
}

const _halfScratchF32 = new Float32Array(1);
const _halfScratchU32 = new Uint32Array(_halfScratchF32.buffer);

/** Conservative round-up conversion of a non-negative float32 to IEEE 754 binary16. */
export function floatToHalfCeil(value: number): number {
  if (!(value > 0)) {
    return 0;
  }
  if (!Number.isFinite(value) || value >= 65504) {
    return 0x7bff;
  }
  _halfScratchF32[0] = value;
  const bits = _halfScratchU32[0]!;
  const exp32 = (bits >>> 23) & 0xff;
  const mant32 = bits & 0x7fffff;
  let exp16 = exp32 - 127 + 15;
  if (exp16 <= 0) {
    if (exp16 < -10) {
      return 1;
    }
    const fullMant = 0x800000 | mant32;
    const shift = 14 - exp16;
    const q = (fullMant + ((1 << shift) - 1)) >>> shift;
    return q;
  }
  if (exp16 >= 31) {
    return 0x7bff;
  }
  let mant16 = mant32 >>> 13;
  if ((mant32 & 0x1fff) !== 0) {
    mant16++;
    if (mant16 === 1024) {
      mant16 = 0;
      exp16++;
      if (exp16 >= 31) {
        return 0x7bff;
      }
    }
  }
  return (exp16 << 10) | mant16;
}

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
}

export interface NaniteInstanceCreateOptions {
  readonly modelMatrix: ArrayLike<number>;
  readonly color?: readonly [number, number, number, number];
  readonly cullMode?: 0 | 1 | 2;
  readonly blend?: boolean;
  readonly visible?: boolean;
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
  readonly directory: NativeLodDirectory;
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
  readonly instances: Set<InternalInstance>;
  alive: boolean;
}

interface TransformEntry {
  readonly slot: number;
  readonly linear: Float64Array;
  references: number;
}

interface InternalInstance extends NaniteInstanceHandle {
  readonly owner: InternalResource;
  readonly anchorHigh: [number, number, number, number];
  readonly anchorLow: [number, number, number, number];
  readonly rotCols: [number, number, number, number, number, number, number, number, number];
  readonly minScale: number;
  readonly maxScale: number;
  readonly transform: TransformEntry;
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

interface StaticSection {
  words: Uint32Array<ArrayBuffer>;
  floats: Float32Array<ArrayBuffer>;
  dirtyMin: number;
  dirtyMax: number;
  writtenExtent: number;
}

class StaticSceneBuffer {
  backing: ManagedBufferBacking;
  buffer: GPUBuffer;
  readonly resources: StaticSection;
  readonly hierarchy: StaticSection;
  private _pendingRelease: ManagedBufferBacking | undefined;

  constructor(
    private readonly _manager: GpuBufferManager,
    initialResourceWords: number,
    initialHierarchyWords: number,
    private readonly _usage: GPUBufferUsageFlags,
    private readonly _maxBindingBytes: number,
    private readonly _onGrow: () => void
  ) {
    const resCap = Math.max(NANITE_RESOURCE_RECORD_WORDS, initialResourceWords);
    const hierCap = Math.max(64, initialHierarchyWords);
    const resAb = new ArrayBuffer(resCap * 4);
    const hierAb = new ArrayBuffer(hierCap * 4);
    this.resources = {
      words: new Uint32Array(resAb),
      floats: new Float32Array(resAb),
      dirtyMin: Infinity,
      dirtyMax: 0,
      writtenExtent: 0,
    };
    this.hierarchy = {
      words: new Uint32Array(hierAb),
      floats: new Float32Array(hierAb),
      dirtyMin: Infinity,
      dirtyMax: 0,
      writtenExtent: 0,
    };
    this.backing = this._createBacking((resCap + hierCap) * 4);
    this.buffer = this.backing.resource.resource!;
  }

  get hierarchyBaseWord(): number {
    return this.resources.words.length;
  }

  ensureCapacity(neededResWords: number, neededHierWords: number, liveHierExtent: number): void {
    const oldResCap = this.resources.words.length;
    const oldHierCap = this.hierarchy.words.length;
    if (neededResWords <= oldResCap && neededHierWords <= oldHierCap) {
      return;
    }

    let nextResCap = oldResCap;
    while (nextResCap < neededResWords) {
      nextResCap *= 2;
    }
    let nextHierCap = oldHierCap;
    while (nextHierCap < neededHierWords) {
      nextHierCap *= 2;
    }

    const maxTotalWords = Math.floor(this._maxBindingBytes / 4);
    if (neededResWords + neededHierWords > maxTotalWords) {
      throw new RangeError(
        `StaticSceneBuffer required ${(neededResWords + neededHierWords) * 4} bytes exceeding storage binding limit ${this._maxBindingBytes}.`
      );
    }
    if (nextResCap + nextHierCap > maxTotalWords) {
      // Clamp power-of-2 over-allocation so resources + hierarchy stays strictly within maxStorageBufferBindingSize.
      const maxRes = Math.max(neededResWords, Math.min(nextResCap, maxTotalWords - neededHierWords));
      nextResCap = Math.min(nextResCap, maxRes);
      nextHierCap = Math.max(neededHierWords, (maxTotalWords - nextResCap) & ~3);
    }

    const nextBacking = this._createBacking((nextResCap + nextHierCap) * 4);
    if (nextResCap > oldResCap) {
      const nextAb = new ArrayBuffer(nextResCap * 4);
      const nextWords = new Uint32Array(nextAb);
      nextWords.set(this.resources.words);
      this.resources.words = nextWords;
      this.resources.floats = new Float32Array(nextAb);
    }
    if (nextHierCap > oldHierCap) {
      const nextAb = new ArrayBuffer(nextHierCap * 4);
      const nextWords = new Uint32Array(nextAb);
      nextWords.set(this.hierarchy.words.subarray(0, Math.min(liveHierExtent, oldHierCap)));
      this.hierarchy.words = nextWords;
      this.hierarchy.floats = new Float32Array(nextAb);
    }

    if (this._pendingRelease !== undefined) {
      // Intermediate unsubmitted buffer has never been seen by GPU commands; safe to release immediately.
      this._manager.releaseBacking(this.backing);
    } else {
      this._pendingRelease = this.backing;
    }
    this.backing = nextBacking;
    this.buffer = nextBacking.resource.resource!;

    const resMark = Math.max(neededResWords, Math.min(this.resources.writtenExtent, nextResCap));
    if (resMark > 0) {
      this.resources.dirtyMin = 0;
      this.resources.dirtyMax = Math.max(this.resources.dirtyMax, resMark);
    }
    const hierMark = Math.max(liveHierExtent, Math.min(this.hierarchy.writtenExtent, nextHierCap));
    if (hierMark > 0) {
      this.hierarchy.dirtyMin = 0;
      this.hierarchy.dirtyMax = Math.max(this.hierarchy.dirtyMax, hierMark);
    }
    this._onGrow();
  }

  markResourceDirty(startWord: number, endWord: number): void {
    _markSectionDirty(this.resources, startWord, endWord);
  }

  markHierarchyDirty(startWord: number, endWord: number): void {
    _markSectionDirty(this.hierarchy, startWord, endWord);
  }

  flush(queue: GPUQueue): ManagedBufferBacking | undefined {
    const resBase = 0;
    if (this.resources.dirtyMin < this.resources.dirtyMax) {
      const start = Math.max(0, this.resources.dirtyMin);
      const end = Math.min(this.resources.words.length, this.resources.dirtyMax);
      if (end > start) {
        queue.writeBuffer(
          this.buffer,
          (resBase + start) * 4,
          this.resources.words.buffer,
          start * 4,
          (end - start) * 4
        );
        if (end > this.resources.writtenExtent) {
          this.resources.writtenExtent = end;
        }
      }
      this.resources.dirtyMin = Infinity;
      this.resources.dirtyMax = 0;
    }
    if (this.hierarchy.dirtyMin < this.hierarchy.dirtyMax) {
      const start = Math.max(0, this.hierarchy.dirtyMin);
      const end = Math.min(this.hierarchy.words.length, this.hierarchy.dirtyMax);
      if (end > start) {
        queue.writeBuffer(
          this.buffer,
          (this.hierarchyBaseWord + start) * 4,
          this.hierarchy.words.buffer,
          start * 4,
          (end - start) * 4
        );
        if (end > this.hierarchy.writtenExtent) {
          this.hierarchy.writtenExtent = end;
        }
      }
      this.hierarchy.dirtyMin = Infinity;
      this.hierarchy.dirtyMax = 0;
    }
    const releaseAfterSubmit = this._pendingRelease;
    this._pendingRelease = undefined;
    return releaseAfterSubmit;
  }

  restorePendingRelease(backing: ManagedBufferBacking): void {
    if (this._pendingRelease === undefined) {
      this._pendingRelease = backing;
    } else {
      this._manager.releaseBacking(backing);
    }
  }

  destroy(): void {
    this._manager.releaseBacking(this.backing);
    if (this._pendingRelease !== undefined) {
      this._manager.releaseBacking(this._pendingRelease);
      this._pendingRelease = undefined;
    }
  }

  private _createBacking(bytes: number): ManagedBufferBacking {
    const res = this._manager.tryCreateBacking({
      label: 'nanite scene static',
      size: bytes,
      usage: this._usage,
    });
    if ('reason' in res) {
      throw new RangeError(`NaniteSceneTable backing rejected (static): ${res.reason}`, { cause: res });
    }
    return res;
  }
}

function _markSectionDirty(sec: StaticSection, startWord: number, endWord: number): void {
  if (endWord <= startWord) {
    return;
  }
  if (startWord < sec.dirtyMin) {
    sec.dirtyMin = startWord;
  }
  if (endWord > sec.dirtyMax) {
    sec.dirtyMax = endWord;
  }
}

const WORD_BUF_DIRTY_PAGE_SHIFT = 10; // 1024 u32 words = 4 KiB dirty page granularity

class GrowableWordBuffer {
  backing: ManagedBufferBacking;
  buffer: GPUBuffer;
  words: Uint32Array<ArrayBuffer>;
  floats: Float32Array<ArrayBuffer>;
  private _dirtyBitmap: Uint32Array;
  private _dirtyPageMin = Infinity;
  private _dirtyPageMax = -1;
  private _needsFullUpload = false;
  private _fullUploadEnd = 0;
  private _writtenExtent = 0;

  constructor(
    private readonly _manager: GpuBufferManager,
    private readonly _label: string,
    initialWords: number,
    private readonly _usage: GPUBufferUsageFlags,
    private readonly _onGrow: () => void
  ) {
    const cap = Math.max(16, initialWords);
    const ab = new ArrayBuffer(cap * 4);
    this.words = new Uint32Array(ab);
    this.floats = new Float32Array(ab);
    this._dirtyBitmap = new Uint32Array(
      Math.max(1, Math.ceil(Math.ceil(cap / (1 << WORD_BUF_DIRTY_PAGE_SHIFT)) / 32))
    );
    this.backing = this._createBacking(cap * 4);
    this.buffer = this.backing.resource.resource!;
  }

  get wordCapacity(): number {
    return this.words.length;
  }

  ensureWords(neededWords: number, liveExtentWords: number): void {
    if (neededWords <= this.words.length) {
      return;
    }
    let nextCap = this.words.length;
    while (nextCap < neededWords) {
      nextCap *= 2;
    }
    const nextAb = new ArrayBuffer(nextCap * 4);
    const nextWords = new Uint32Array(nextAb);
    nextWords.set(this.words.subarray(0, Math.min(liveExtentWords, this.words.length)));
    const nextBacking = this._createBacking(nextCap * 4);
    this._manager.releaseBacking(this.backing);
    this.backing = nextBacking;
    this.buffer = nextBacking.resource.resource!;
    this.words = nextWords;
    this.floats = new Float32Array(nextAb);
    const nextBitmapWords = Math.max(
      1,
      Math.ceil(Math.ceil(nextCap / (1 << WORD_BUF_DIRTY_PAGE_SHIFT)) / 32)
    );
    if (nextBitmapWords > this._dirtyBitmap.length) {
      this._dirtyBitmap = new Uint32Array(nextBitmapWords);
    } else {
      this._dirtyBitmap.fill(0);
    }
    this._dirtyPageMin = Infinity;
    this._dirtyPageMax = -1;
    const markEnd = Math.max(liveExtentWords, Math.min(this._writtenExtent, nextCap));
    if (markEnd > 0) {
      this._needsFullUpload = true;
      this._fullUploadEnd = Math.max(this._fullUploadEnd, markEnd);
    }
    this._onGrow();
  }

  markDirty(startWord: number, endWord: number): void {
    if (endWord <= startWord) {
      return;
    }
    if (endWord > this._writtenExtent) {
      this._writtenExtent = endWord;
    }
    if (this._needsFullUpload) {
      if (endWord > this._fullUploadEnd) {
        this._fullUploadEnd = endWord;
      }
      return;
    }
    const firstPage = startWord >>> WORD_BUF_DIRTY_PAGE_SHIFT;
    const lastPage = (endWord - 1) >>> WORD_BUF_DIRTY_PAGE_SHIFT;
    if (firstPage < this._dirtyPageMin) {
      this._dirtyPageMin = firstPage;
    }
    if (lastPage > this._dirtyPageMax) {
      this._dirtyPageMax = lastPage;
    }
    const firstWord = firstPage >>> 5;
    const lastWord = lastPage >>> 5;
    if (firstWord === lastWord) {
      const count = lastPage - firstPage + 1;
      const mask = count === 32 ? 0xffffffff : (((1 << count) - 1) << (firstPage & 31)) >>> 0;
      this._dirtyBitmap[firstWord] = (this._dirtyBitmap[firstWord]! | mask) >>> 0;
      return;
    }
    const headMask = (0xffffffff << (firstPage & 31)) >>> 0;
    this._dirtyBitmap[firstWord] = (this._dirtyBitmap[firstWord]! | headMask) >>> 0;
    for (let w = firstWord + 1; w < lastWord; w++) {
      this._dirtyBitmap[w] = 0xffffffff;
    }
    const tailShift = (lastPage & 31) + 1;
    const tailMask = tailShift === 32 ? 0xffffffff : ((1 << tailShift) - 1) >>> 0;
    this._dirtyBitmap[lastWord] = (this._dirtyBitmap[lastWord]! | tailMask) >>> 0;
  }

  flush(queue: GPUQueue): boolean {
    const totalWords = this.words.length;
    if (this._needsFullUpload) {
      this._needsFullUpload = false;
      const end = Math.min(totalWords, this._fullUploadEnd);
      this._fullUploadEnd = 0;
      this._dirtyPageMin = Infinity;
      this._dirtyPageMax = -1;
      if (end > 0) {
        queue.writeBuffer(this.buffer, 0, this.words.buffer, 0, end * 4);
        if (end > this._writtenExtent) {
          this._writtenExtent = end;
        }
        return true;
      }
      return false;
    }
    if (this._dirtyPageMin > this._dirtyPageMax) {
      return false;
    }
    const startPage = this._dirtyPageMin;
    const endPage = this._dirtyPageMax;
    this._dirtyPageMin = Infinity;
    this._dirtyPageMax = -1;

    const minWordIdx = startPage >>> 5;
    const maxWordIdx = Math.min(this._dirtyBitmap.length - 1, endPage >>> 5);
    let uploaded = false;
    let runStart = -1;
    let runEnd = -1;
    const emitRun = (sPage: number, ePage: number) => {
      const sWord = sPage << WORD_BUF_DIRTY_PAGE_SHIFT;
      const eWord = Math.min(totalWords, (ePage + 1) << WORD_BUF_DIRTY_PAGE_SHIFT);
      if (eWord > sWord) {
        queue.writeBuffer(this.buffer, sWord * 4, this.words.buffer, sWord * 4, (eWord - sWord) * 4);
        if (eWord > this._writtenExtent) {
          this._writtenExtent = eWord;
        }
        uploaded = true;
      }
    };
    for (let wIdx = minWordIdx; wIdx <= maxWordIdx; wIdx++) {
      let bits = this._dirtyBitmap[wIdx]!;
      if (bits === 0) {
        if (runStart !== -1) {
          emitRun(runStart, runEnd);
          runStart = -1;
        }
        continue;
      }
      this._dirtyBitmap[wIdx] = 0;
      const basePage = wIdx << 5;
      while (bits !== 0) {
        const lsb = bits & -bits;
        const bit = 31 - Math.clz32(lsb);
        bits ^= lsb;
        const page = basePage + bit;
        if (runStart === -1) {
          runStart = page;
          runEnd = page;
        } else if (page === runEnd + 1) {
          runEnd = page;
        } else {
          emitRun(runStart, runEnd);
          runStart = page;
          runEnd = page;
        }
      }
    }
    if (runStart !== -1) {
      emitRun(runStart, runEnd);
    }
    return uploaded;
  }

  destroy(): void {
    this._manager.releaseBacking(this.backing);
  }

  private _createBacking(bytes: number): ManagedBufferBacking {
    const res = this._manager.tryCreateBacking({
      label: this._label,
      size: bytes,
      usage: this._usage,
    });
    if ('reason' in res) {
      throw new RangeError(`NaniteSceneTable backing rejected (${this._label}): ${res.reason}`, {
        cause: res,
      });
    }
    return res;
  }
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
  private readonly _transforms: TransformEntry[] = [];
  private _transformStride = INITIAL_TRANSFORM_SLOTS;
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
  private _pendingStaticRelease: ManagedBufferBacking | undefined;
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
    } catch (error) {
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
   * Allocate (or reuse) a GPU dynamic node-bounds span (6 f32 per child slot + 1 trailing root slot)
   * for a resource. Slot `dynSlotBase + nodeCount * 4` stores the resource's refitted dynamic root AABB.
   */
  allocateResourceDynNodeBounds(resource: NaniteResourceHandle): number {
    const res = this._requireLiveResource(resource);
    const neededSlots = res.nodeCount * 4 + 1;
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
      let nextCap = Math.max(64, this._dynNodeBoundsCapacitySlots);
      while (nextCap < requiredCap) {
        nextCap *= 2;
      }
      const nextBacking = this._createDynNodeBoundsBacking(nextCap);
      this._pendingDynBoundsRelease.push(this._dynNodeBoundsBacking);
      this._dynNodeBoundsBacking = nextBacking;
      this._dynNodeBoundsBuffer = nextBacking.resource.resource!;
      this._dynNodeBoundsCapacitySlots = nextCap;
      this.dynNodeBoundsRevision++;
      this.bindingRevision++;
    }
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
   * Register a validated v2 Nanite directory once in shared local-metre hierarchy space.
   */
  registerResource(directory: NativeLodDirectory): NaniteResourceHandle {
    this._requireAlive();
    if (directory.format !== 'native-lod-directory-v2' || directory.clusterLod === undefined) {
      throw new Error('Dynamic native LOD requires v2 cluster error metadata.');
    }
    const nodeCount = directory.hierarchy.length / 60;
    const clusterCount = directory.clusterLod.length / 5;
    const pageCount = directory.pages.length;
    if (
      !Number.isInteger(nodeCount) ||
      nodeCount < 1 ||
      nodeCount >= 0x10000000 ||
      !Number.isInteger(clusterCount) ||
      clusterCount < 1 ||
      clusterCount > 0xffffffff ||
      !Number.isInteger(pageCount) ||
      pageCount < 1 ||
      pageCount > 0xffffffff
    ) {
      throw new RangeError('Native resource dimensions exceed 32-bit unified Nanite scene limits.');
    }
    if (directory.roots.length < 1) {
      throw new RangeError('Native resource must define at least one root hierarchy node.');
    }

    // Longest-path tree layering and shared-internal-node guard.
    const depths = new Int16Array(nodeCount).fill(-1);
    const parentCount = new Uint32Array(nodeCount);
    const visit = (node: number, depth: number): void => {
      if (depth <= depths[node]!) {
        return;
      }
      depths[node] = depth;
      for (let child = 0; child < 4; child++) {
        if (directory.hierarchy[node * 60 + 48 + child * 3] === 0xffffffff) {
          const childNode = directory.hierarchy[node * 60 + 32 + child * 4 + 3]!;
          parentCount[childNode] = parentCount[childNode]! + 1;
          if (parentCount[childNode]! > 1) {
            throw new Error(
              `Unified hierarchy node DAG detected (resource=${directory.resource}, childNode=${childNode}, parents=${parentCount[childNode]}).`
            );
          }
          visit(childNode, depth + 1);
        }
      }
    };
    for (const root of directory.roots) {
      if (parentCount[root]! > 0) {
        throw new Error(`Hierarchy root node ${root} also has an internal parent edge.`);
      }
      parentCount[root] = 1;
      visit(root, 0);
    }
    let levelCount = 0;
    for (const depth of depths) {
      levelCount = Math.max(levelCount, depth + 1);
    }

    const groupCount = directory.groups.length;
    const partBase = new Uint32Array(groupCount + 1);
    let partCount = 0;
    let groupPageListCount = 0;
    for (let g = 0; g < groupCount; g++) {
      const grp = directory.groups[g]!;
      partBase[g] = partCount;
      partCount += grp.parts.length;
      groupPageListCount += grp.pages.length;
    }
    partBase[groupCount] = partCount;

    const locations = nodeCount * 4;
    const locationGroup = new Int16Array(locations).fill(-1);
    const locationPart = new Int16Array(locations).fill(-1);
    const partCounters = new Int32Array(partCount);
    for (let g = 0; g < groupCount; g++) {
      const parts = directory.groups[g]!.parts;
      for (let p = 0; p < parts.length; p++) {
        const part = parts[p]!;
        if (part.numClusters > 0x3fff) {
          throw new RangeError('Hierarchy leaf part cluster count exceeds 14-bit limit (16383).');
        }
        const idx = partBase[g]! + p;
        const leaf = part.leafCounter;
        partCounters[idx] = (leaf << 16) >> 16;
        for (const loc of part.locations) {
          locationGroup[loc] = g;
          locationPart[loc] = idx;
        }
      }
    }

    const pageClusterBase = new Uint32Array(pageCount + 1);
    const clusterPage = new Uint32Array(clusterCount);
    const clusterTriCount = new Uint32Array(clusterCount);
    const streamingLeaf = new Uint8Array(clusterCount);
    let cCursor = 0;
    for (let p = 0; p < pageCount; p++) {
      pageClusterBase[p] = cCursor;
      const rows = directory.pages[p]!.clusters;
      if (rows instanceof Uint32Array) {
        for (let i = 0; i < rows.length; i += nativeLodClusterStride) {
          clusterPage[cCursor] = p;
          clusterTriCount[cCursor] = rows[i + 1]!;
          streamingLeaf[cCursor] = (rows[i + 2]! & 2) !== 0 ? 1 : 0;
          cCursor++;
        }
      } else {
        for (const row of rows) {
          clusterPage[cCursor] = p;
          clusterTriCount[cCursor] = row.triangles;
          streamingLeaf[cCursor] = (row.flags & 2) !== 0 ? 1 : 0;
          cCursor++;
        }
      }
    }
    pageClusterBase[pageCount] = cCursor;
    if (cCursor !== clusterCount) {
      throw new RangeError('Directory page cluster count disagrees with clusterLod length.');
    }

    const dependentGroups: number[][] = Array.from({ length: pageCount }, () => []);
    for (let g = 0; g < groupCount; g++) {
      for (const page of directory.groups[g]!.pages) {
        dependentGroups[page]!.push(g);
      }
    }

    // Allocate slots & spans before mutating buffers.
    let resourceSlot = this._resourceFreelist.allocateLowest();
    if (resourceSlot === -1) {
      const nextCap = this._resourceFreelist.capacity * 2;
      this._resourceFreelist.grow(nextCap);
      resourceSlot = this._resourceFreelist.allocateLowest();
    }

    const nodeWords = nodeCount * 4 * NANITE_NODE_CHILD_WORDS;
    const clusterLodWords = clusterCount * NANITE_CLUSTER_LOD_WORDS;
    const rootsWords = directory.roots.length;
    const groupPageRangesWords = groupCount * 2;
    const groupPageListWords = groupPageListCount;
    const hierarchyWords =
      nodeWords + clusterLodWords + rootsWords + groupPageRangesWords + groupPageListWords;
    let hierarchyOffset = this._hierarchyAlloc.allocate(hierarchyWords);
    while (hierarchyOffset === -1) {
      this._hierarchyAlloc.grow(this._hierarchyAlloc.capacity * 2);
      hierarchyOffset = this._hierarchyAlloc.allocate(hierarchyWords);
    }
    this._staticBuf.ensureCapacity(
      this._resourceFreelist.capacity * NANITE_RESOURCE_RECORD_WORDS,
      Math.max(this._hierarchyAlloc.capacity, this._hierarchyAlloc.highWater),
      this._hierarchyAlloc.highWater
    );

    const pageReadyWords = Math.ceil(pageCount / 32);
    const groupReadyWords = Math.ceil(Math.max(1, groupCount) / 32);
    const partCountersWords = partCount;
    const streamingLeafWords = Math.ceil(clusterCount / 32);
    const residencyWords =
      pageReadyWords + groupReadyWords + partCountersWords + streamingLeafWords + clusterCount;
    let residencyOffset = this._residencyAlloc.allocate(residencyWords);
    while (residencyOffset === -1) {
      const liveExtent = this._residencyAlloc.highWater;
      this._residencyAlloc.grow(this._residencyAlloc.capacity * 2);
      this._residencyBuf.ensureWords(this._residencyAlloc.capacity, liveExtent);
      residencyOffset = this._residencyAlloc.allocate(residencyWords);
    }
    this._residencyBuf.ensureWords(this._residencyAlloc.highWater, this._residencyAlloc.highWater);

    // Populate staticScene hierarchy section in local metres.
    const nodeBase = hierarchyOffset;
    const clusterLodBase = nodeBase + nodeWords;
    const rootsBase = clusterLodBase + clusterLodWords;
    const groupPageRangesBase = rootsBase + rootsWords;
    const groupPageListBase = groupPageRangesBase + groupPageRangesWords;

    const hWordsSrc =
      directory.hierarchy instanceof Uint32Array ? directory.hierarchy : new Uint32Array(directory.hierarchy);
    const hFloatsSrc = new Float32Array(hWordsSrc.buffer, hWordsSrc.byteOffset, hWordsSrc.length);
    const lodWordsSrc =
      directory.clusterLod instanceof Uint32Array
        ? directory.clusterLod
        : new Uint32Array(directory.clusterLod);
    const lodFloatsSrc = new Float32Array(lodWordsSrc.buffer, lodWordsSrc.byteOffset, lodWordsSrc.length);

    const hw = this._staticBuf.hierarchy.words;
    const hf = this._staticBuf.hierarchy.floats;
    hw.fill(0, hierarchyOffset, hierarchyOffset + hierarchyWords);

    for (let loc = 0; loc < locations; loc++) {
      const node = loc >>> 2;
      const child = loc & 3;
      const sphereSrc = node * 60 + child * 4;
      const misc0Src = node * 60 + 16 + child * 4;
      const misc1Src = node * 60 + 32 + child * 4;
      const out = nodeBase + loc * NANITE_NODE_CHILD_WORDS;

      hf[out] = hFloatsSrc[sphereSrc]! * 0.01;
      hf[out + 1] = hFloatsSrc[sphereSrc + 1]! * 0.01;
      hf[out + 2] = hFloatsSrc[sphereSrc + 2]! * 0.01;
      hf[out + 3] = hFloatsSrc[sphereSrc + 3]! * 0.01;

      const bx = hFloatsSrc[misc0Src]! * 0.01;
      const by = hFloatsSrc[misc0Src + 1]! * 0.01;
      const bz = hFloatsSrc[misc0Src + 2]! * 0.01;
      const ex = hFloatsSrc[misc1Src]! * 0.01;
      const ey = hFloatsSrc[misc1Src + 1]! * 0.01;
      const ez = hFloatsSrc[misc1Src + 2]! * 0.01;
      hf[out + 4] = bx;
      hf[out + 5] = by;
      hf[out + 6] = bz;

      const errors = hWordsSrc[misc0Src + 3]!;
      hf[out + 7] = Math.abs(binary16Table[errors >>> 16]!) * 0.01;
      if (
        !Number.isFinite(bx) ||
        !Number.isFinite(by) ||
        !Number.isFinite(bz) ||
        !Number.isFinite(ex) ||
        !Number.isFinite(ey) ||
        !Number.isFinite(ez) ||
        ex < 0 ||
        ey < 0 ||
        ez < 0
      ) {
        hf[out + 8] = -1;
        hf[out + 9] = -1;
        hf[out + 10] = -1;
      } else {
        hf[out + 8] = ex;
        hf[out + 9] = ey;
        hf[out + 10] = ez;
      }
      hf[out + 11] = binary16Table[errors & 65535]! * 0.01;

      const range = hWordsSrc[node * 60 + 48 + child * 3]!;
      const count = (hWordsSrc[node * 60 + 48 + child * 3 + 1]! >>> 16) & 511;
      if (range === 0xffffffff) {
        hw[out + 12] = 1;
        hw[out + 13] = hWordsSrc[misc1Src + 3]!;
      } else if (range !== 0 || count !== 0) {
        const group = locationGroup[loc]!;
        const partIndex = locationPart[loc]!;
        const part = directory.groups[group]!.parts[partIndex - partBase[group]!]!;
        hw[out + 12] = 2 | ((part.numClusters & 0x3fff) << 2);
        hw[out + 13] = pageClusterBase[part.page]! + part.firstCluster;
        hw[out + 14] = group;
        hw[out + 15] = partIndex;
      }
    }

    // Mark internal links whose children violate monotonic LOD error or sphere containment.
    let hasStopDescent = false;
    for (let loc = 0; loc < locations; loc++) {
      const out = nodeBase + loc * NANITE_NODE_CHILD_WORDS;
      if ((hw[out + 12]! & 3) !== 1) {
        continue;
      }
      const pMaxErr = hf[out + 11]!;
      const pcx = hf[out]!;
      const pcy = hf[out + 1]!;
      const pcz = hf[out + 2]!;
      const pr = hf[out + 3]!;
      const childNode = hw[out + 13]!;
      let stopDescent = false;
      for (let ch = 0; ch < 4; ch++) {
        const cOut = nodeBase + (childNode * 4 + ch) * NANITE_NODE_CHILD_WORDS;
        if ((hw[cOut + 12]! & 3) === 0) {
          continue;
        }
        const cMaxErr = hf[cOut + 11]!;
        const ccx = hf[cOut]!;
        const ccy = hf[cOut + 1]!;
        const ccz = hf[cOut + 2]!;
        const cr = hf[cOut + 3]!;
        if (
          cMaxErr > pMaxErr * (1 + 1e-4) ||
          Math.hypot(ccx - pcx, ccy - pcy, ccz - pcz) + cr > pr * (1 + 1e-4) + 1e-4
        ) {
          stopDescent = true;
          break;
        }
      }
      if (stopDescent) {
        hw[out + 12] = (hw[out + 12]! | NANITE_CHILD_FLAG_STOP_DESCENT) >>> 0;
        hasStopDescent = true;
      }
    }

    // Derive resource-wide tight local AABB across root node children.
    let boundsMinX = Infinity;
    let boundsMinY = Infinity;
    let boundsMinZ = Infinity;
    let boundsMaxX = -Infinity;
    let boundsMaxY = -Infinity;
    let boundsMaxZ = -Infinity;
    let rootSentinel = false;
    for (let r = 0; r < rootsWords; r++) {
      const rootNode = directory.roots[r]!;
      hw[rootsBase + r] = rootNode;
      for (let ch = 0; ch < 4; ch++) {
        const out = nodeBase + (rootNode * 4 + ch) * NANITE_NODE_CHILD_WORDS;
        if ((hw[out + 12]! & 3) === 0) {
          continue;
        }
        const ex = hf[out + 8]!;
        if (ex < 0) {
          rootSentinel = true;
          break;
        }
        const bx = hf[out + 4]!;
        const by = hf[out + 5]!;
        const bz = hf[out + 6]!;
        const ey = hf[out + 9]!;
        const ez = hf[out + 10]!;
        boundsMinX = Math.min(boundsMinX, bx - ex);
        boundsMinY = Math.min(boundsMinY, by - ey);
        boundsMinZ = Math.min(boundsMinZ, bz - ez);
        boundsMaxX = Math.max(boundsMaxX, bx + ex);
        boundsMaxY = Math.max(boundsMaxY, by + ey);
        boundsMaxZ = Math.max(boundsMaxZ, bz + ez);
      }
      if (rootSentinel) {
        break;
      }
    }
    if (rootSentinel || !(boundsMinX <= boundsMaxX)) {
      boundsMinX = 1;
      boundsMinY = 1;
      boundsMinZ = 1;
      boundsMaxX = -1;
      boundsMaxY = -1;
      boundsMaxZ = -1;
    }

    for (let c = 0; c < clusterCount; c++) {
      const src = c * 5;
      const out = clusterLodBase + c * NANITE_CLUSTER_LOD_WORDS;
      hf[out] = lodFloatsSrc[src]! * 0.01;
      hf[out + 1] = lodFloatsSrc[src + 1]! * 0.01;
      hf[out + 2] = lodFloatsSrc[src + 2]! * 0.01;
      hf[out + 3] = lodFloatsSrc[src + 3]! * 0.01;
      hf[out + 4] = binary16Table[lodWordsSrc[src + 4]! & 65535]! * 0.01;
      hw[out + 5] = clusterPage[c]!;
      hw[out + 6] = clusterTriCount[c]!;
    }

    let pgCursor = 0;
    for (let g = 0; g < groupCount; g++) {
      const pages = directory.groups[g]!.pages;
      hw[groupPageRangesBase + g * 2] = pgCursor;
      hw[groupPageRangesBase + g * 2 + 1] = pages.length;
      for (let i = 0; i < pages.length; i++) {
        hw[groupPageListBase + pgCursor++] = pages[i]!;
      }
    }
    this._staticBuf.markHierarchyDirty(hierarchyOffset, hierarchyOffset + hierarchyWords);

    // Populate initial residencyData.
    const pageReadyWordBase = residencyOffset;
    const groupReadyWordBase = pageReadyWordBase + pageReadyWords;
    const partCounterBase = groupReadyWordBase + groupReadyWords;
    const streamingLeafWordBase = partCounterBase + partCountersWords;
    const clusterSlotBase = streamingLeafWordBase + streamingLeafWords;

    const rw = this._residencyBuf.words;
    rw.fill(0, residencyOffset, streamingLeafWordBase + streamingLeafWords);
    for (let p = 0; p < partCount; p++) {
      rw[partCounterBase + p] = partCounters[p]! >>> 0;
    }
    for (let c = 0; c < clusterCount; c++) {
      if (streamingLeaf[c] !== 0) {
        const w = streamingLeafWordBase + (c >>> 5);
        rw[w] = (rw[w]! | (1 << (c & 31))) >>> 0;
      }
    }
    rw.fill(0xffffffff, clusterSlotBase, clusterSlotBase + clusterCount);
    this._residencyBuf.markDirty(residencyOffset, residencyOffset + residencyWords);

    // Write 24-word ResourceRecord.
    const rBase = resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
    const resW = this._staticBuf.resources.words;
    const resF = this._staticBuf.resources.floats;
    resW.set(
      [
        nodeCount,
        clusterCount,
        pageCount,
        levelCount,
        rootsWords,
        nodeBase,
        clusterLodBase,
        rootsBase,
        groupPageRangesBase,
        groupPageListBase,
        pageReadyWordBase,
        groupReadyWordBase,
        partCounterBase,
        streamingLeafWordBase,
        clusterSlotBase,
        0,
      ],
      rBase
    );
    resF[rBase + 16] = boundsMinX;
    resF[rBase + 17] = boundsMinY;
    resF[rBase + 18] = boundsMinZ;
    resF[rBase + 19] = boundsMaxX;
    resF[rBase + 20] = boundsMaxY;
    resF[rBase + 21] = boundsMaxZ;
    resW[rBase + 22] = 0;
    resW[rBase + 23] = 0;
    this._staticBuf.markResourceDirty(rBase, rBase + NANITE_RESOURCE_RECORD_WORDS);

    if (levelCount > this._maxHierarchyDepth) {
      this._maxHierarchyDepth = levelCount;
    }
    if (hasStopDescent) {
      this._stopDescentResourceCount++;
    }

    const record: InternalResource = {
      resourceSlot,
      pageCount,
      nodeCount,
      clusterCount,
      directory,
      groupCount,
      partCount,
      levelCount,
      rootCount: rootsWords,
      hasStopDescent,
      hierarchyOffset,
      hierarchyWords,
      nodeCentroidOffset: -1,
      nodeCentroidWords: 0,
      dynBoundsSlotOffset: -1,
      dynBoundsSlotCount: 0,
      residencyOffset,
      residencyWords,
      pageReadyWordRel: 0,
      pageReadyWords,
      groupReadyWordRel: pageReadyWords,
      groupReadyWords,
      partCounterRel: pageReadyWords + groupReadyWords,
      streamingLeafWordRel: pageReadyWords + groupReadyWords + partCountersWords,
      streamingLeafWords,
      clusterSlotRel: pageReadyWords + groupReadyWords + partCountersWords + streamingLeafWords,
      pageClusterBase,
      dependentGroups,
      partBase,
      pageReady: new Uint8Array(pageCount),
      missingCounts: Uint16Array.from(directory.groups, (g) => g.pages.length),
      groupsReady: new Uint8Array(groupCount),
      partCounters,
      streamingLeaf,
      clusterSlots: new Uint32Array(clusterCount).fill(0xffffffff),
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

      const group = res.directory.groups[g]!;
      for (const parent of group.parents) {
        const part = res.directory.groups[parent.group]!.parts[parent.part]!;
        const pIdx = res.partBase[parent.group]! + parent.part;
        const nextCounter = res.partCounters[pIdx]! + (complete ? -1 : 1);
        res.partCounters[pIdx] = nextCounter;
        rw[partBase + pIdx] = nextCounter >>> 0;
        this._residencyBuf.markDirty(partBase + pIdx, partBase + pIdx + 1);

        const parentPageClusterBase = res.pageClusterBase[part.page]!;
        const leafVal = complete ? 0 : 1;
        for (const c of parent.clusters) {
          const clusterIdx = parentPageClusterBase + c;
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
        Math.max(this._hierarchyAlloc.capacity, this._hierarchyAlloc.highWater),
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

    const requestSpanWords = Math.ceil((res.pageCount * 2) / 32);
    const historySpanWords = Math.ceil(res.clusterCount / 32);
    const requestRelWord = this._allocateStateSpan('request', requestSpanWords);
    const historyRelWord = this._allocateStateSpan('history', historySpanWords);

    this._pendingStateClears.push({ section: 'request', relWord: requestRelWord, length: requestSpanWords });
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
    instW[instBase + 12] = transform.slot;
    instW[instBase + 13] = cullMode;
    instW[instBase + 14] = options.blend ? 1 : 0;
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
    if (state.featureMapWordOffset !== undefined && inst.featureMapWordOffset !== state.featureMapWordOffset) {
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

    if (recordChanged) {
      const base = inst.instanceId * NANITE_INSTANCE_RECORD_WORDS;
      const w = this._instancesBuf.words;
      w[base + 13] = ((inst.cullMode & 0x3) | ((inst.instStyleWordOffset << 2) >>> 0)) >>> 0;
      w[base + 14] = (
        (inst.blend ? 1 : 0) |
        (inst.hasInstanceStyle ? 2 : 0) |
        (inst.hasFeatureStyle ? 4 : 0) |
        (inst.mixedTranslucent ? 8 : 0) |
        (inst.hasOutline ? 16 : 0) |
        (inst.hasOutlineXray ? 32 : 0) |
        (inst.hasFeatureTransform ? 64 : 0)
      ) >>> 0;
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

  removeInstance(instance: NaniteInstanceHandle): void {
    const inst = this._requireLiveInstance(instance);
    inst.alive = false;
    if (inst.activeIndex !== -1) {
      this._swapRemoveActive(inst);
      this.activeInstanceRevision++;
    }
    inst.owner.instances.delete(inst);
    this._releaseTransform(inst.transform);
    this._requestAlloc.free(inst.requestRelWord, inst.requestSpanWords);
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

  /** Zero-allocation visitor used by NaniteFeedback when decoding page demand bits. */
  forEachLiveInstanceRequest(
    visitor: (handle: NaniteInstanceHandle, requestRelWord: number, pageCount: number) => void
  ): void {
    for (let i = 0; i < this._activeInstances.length; i++) {
      const inst = this._activeInstances[i]!;
      visitor(inst, inst.requestRelWord, inst.pageCount);
    }
  }

  /** Flush dirty CPU tables via queue.writeBuffer and encode state migrations/clears on encoder. */
  flush(encoder: GPUCommandEncoder): NaniteSceneFlushTransaction {
    this._requireAlive();
    if (this._hzbViewDirty && this._lastHzbView !== undefined) {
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
    this._instanceCullsBuf.flush(queue);
    this._instancesBuf.flush(queue);
    this._transformsBuf.flush(queue);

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
    this._pendingStateClears.length = 0;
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
    w[base + 22] = (
      (inst.cullMode & 0x3) |
      (inst.blend ? 4 : 0) |
      (inst.alphaZero ? 8 : 0) |
      (inst.mixedTranslucent ? 16 : 0) |
      (inst.hasOutline ? 32 : 0) |
      (inst.hasOutlineXray ? 64 : 0) |
      (inst.hasFeatureTransform ? 128 : 0) |
      (inst.hasExplodeTransform ? 256 : 0) |
      (inst.hasDynNodeBounds ? 512 : 0)
    ) >>> 0;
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
    for (const existing of this._transforms) {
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

    let slot = this._transformFreelist.allocateLowest();
    if (slot === -1) {
      const oldStride = this._transformStride;
      const newStride = oldStride * 2;
      this._transformFreelist.grow(newStride);
      this._transformStride = newStride;
      this._transformsBuf.ensureWords(newStride * 48, oldStride * 48);
      // Repack high slice to low slice so non-empty regions never overlap.
      if (this._transforms.length > 0) {
        const f = this._transformsBuf.floats;
        f.copyWithin(newStride * 32, oldStride * 32, oldStride * 48);
        f.copyWithin(newStride * 16, oldStride * 16, oldStride * 32);
        this._transformsBuf.markDirty(0, newStride * 48);
      }
      this._currentViewDirty = true;
      this._prevViewDirty = true;
      this._hzbViewDirty = true;
      slot = this._transformFreelist.allocateLowest();
    }

    const entry: TransformEntry = { slot, linear, references: 1 };
    this._transforms[slot] = entry;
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

  private _releaseTransform(entry: TransformEntry): void {
    entry.references--;
    if (entry.references === 0) {
      delete this._transforms[entry.slot];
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
    const bytes = Math.max(64, slotCapacity * 6 * 4);
    const res = this._manager.tryCreateBacking({
      label: 'nanite scene dyn node bounds',
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in res) {
      throw new RangeError(`NaniteSceneTable dynNodeBounds rejected: ${res.reason}`, { cause: res });
    }
    return res;
  }
}

function _equalMat16(a: Float64Array, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Derive conservative cluster local-metre AABBs for unified HZB culling.
 * Uses packed FPackedCluster boxes when present, else quantized origin+bitrange, else clusterLod spheres, else sentinel.
 */
export function computeQuantizedClusterBoxes(
  data: NativeGeometryData,
  directory?: NativeLodDirectory,
  pageIndex?: number
): Float32Array<ArrayBuffer> {
  const packed = readPackedClusterBoxes(data);
  if (packed !== undefined) {
    return packed;
  }
  const count = data.clusterCount;
  const params = data.parameters;
  const out = new Float32Array(count * 8);
  let pageClusterBase = 0;
  if (directory !== undefined && pageIndex !== undefined) {
    for (let p = 0; p < pageIndex; p++) {
      pageClusterBase += Math.floor(
        directory.pages[p]!.clusters instanceof Uint32Array
          ? directory.pages[p]!.clusters.length / nativeLodClusterStride
          : directory.pages[p]!.clusters.length
      );
    }
  }
  const lod = directory?.clusterLod;
  const lodWords = lod === undefined ? undefined : lod instanceof Uint32Array ? lod : new Uint32Array(lod);
  const lodFloats =
    lodWords === undefined
      ? undefined
      : new Float32Array(lodWords.buffer, lodWords.byteOffset, lodWords.length);
  for (let c = 0; c < count; c++) {
    const pBase = c * 64;
    const bx = params[pBase + 17]!;
    const by = params[pBase + 18]!;
    const bz = params[pBase + 19]!;
    if (bx <= 21 && by <= 21 && bz <= 21) {
      const scale = 2 ** -(params[pBase + 20]! | 0) * 0.01;
      for (let axis = 0; axis < 3; axis++) {
        const bits = params[pBase + 17 + axis]!;
        const origin = params[pBase + 14 + axis]! | 0;
        const span = bits === 0 ? 0 : (1 << bits) - 1;
        const lo = origin * scale;
        const hi = (origin + span) * scale;
        const pad = 0.5 * scale + Math.max(Math.abs(lo), Math.abs(hi)) * 2 ** -22;
        out[c * 8 + axis] = lo - pad;
        out[c * 8 + 4 + axis] = hi + pad;
      }
      out[c * 8 + 3] = 1;
      continue;
    }
    if (lodFloats !== undefined && pageIndex !== undefined) {
      const idx = (pageClusterBase + c) * 5;
      const r = lodFloats[idx + 3]! * 0.01;
      const cx = lodFloats[idx]! * 0.01;
      const cy = lodFloats[idx + 1]! * 0.01;
      const cz = lodFloats[idx + 2]! * 0.01;
      const pad = Math.max(Math.abs(cx), Math.abs(cy), Math.abs(cz), r) * 2 ** -21;
      out[c * 8] = cx - r - pad;
      out[c * 8 + 1] = cy - r - pad;
      out[c * 8 + 2] = cz - r - pad;
      out[c * 8 + 4] = cx + r + pad;
      out[c * 8 + 5] = cy + r + pad;
      out[c * 8 + 6] = cz + r + pad;
      out[c * 8 + 3] = 1;
      continue;
    }
    // Sentinel lo.x > hi.x skips HZB occlusion so fallback clusters remain conservatively visible.
    out[c * 8] = 1;
    out[c * 8 + 4] = -1;
  }
  return out;
}

/**
 * Synthesize a 1-page v2 directory for bootstrap root geometry so it runs directly through NaniteSceneTable.
 * Returns undefined if the geometry has no renderable clusters.
 */
export function buildBootstrapRootDirectory(
  data: NativeGeometryData,
  key: string,
  boxes: Float32Array
): NativeLodDirectory<Uint32Array> | undefined {
  const clusterCount = data.clusterCount;
  const params = data.parameters;
  const pageRows = new Uint32Array(clusterCount * nativeLodClusterStride);
  const clusterLod = new Uint32Array(clusterCount * 5);
  const lodFloats = new Float32Array(clusterLod.buffer);

  const leafRuns: { firstCluster: number; numClusters: number }[] = [];
  let runStart = -1;
  let runCount = 0;

  for (let c = 0; c < clusterCount; c++) {
    const src = c * 64;
    const dst = c * nativeLodClusterStride;
    const vCount = params[src]!;
    const tCount = params[src + 1]!;
    const firstIndex = params[src + 24]!;
    const renderable = firstIndex !== 0xffffffff && tCount > 0;
    pageRows[dst] = vCount;
    pageRows[dst + 1] = tCount;
    pageRows[dst + 2] = (params[src + 29]! | (renderable ? 2 : 0)) >>> 0;
    pageRows[dst + 3] = params[src + 23]!;
    pageRows[dst + 4] = firstIndex;

    const minX = boxes[c * 8]!;
    const maxX = boxes[c * 8 + 4]!;
    if (minX <= maxX) {
      const minY = boxes[c * 8 + 1]!;
      const minZ = boxes[c * 8 + 2]!;
      const maxY = boxes[c * 8 + 5]!;
      const maxZ = boxes[c * 8 + 6]!;
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      const cz = (minZ + maxZ) * 0.5;
      const r = Math.hypot(maxX - cx, maxY - cy, maxZ - cz);
      lodFloats[c * 5] = cx * 100;
      lodFloats[c * 5 + 1] = cy * 100;
      lodFloats[c * 5 + 2] = cz * 100;
      lodFloats[c * 5 + 3] = r * 100;
    } else {
      lodFloats[c * 5 + 3] = 1e6;
    }
    clusterLod[c * 5 + 4] = 0;

    if (renderable) {
      if (runStart === -1) {
        runStart = c;
        runCount = 1;
      } else if (runCount === 256) {
        leafRuns.push({ firstCluster: runStart, numClusters: runCount });
        runStart = c;
        runCount = 1;
      } else {
        runCount++;
      }
    } else if (runStart !== -1) {
      leafRuns.push({ firstCluster: runStart, numClusters: runCount });
      runStart = -1;
      runCount = 0;
    }
  }
  if (runStart !== -1) {
    leafRuns.push({ firstCluster: runStart, numClusters: runCount });
  }
  if (leafRuns.length === 0) {
    return undefined;
  }

  const nodeCount = Math.ceil(leafRuns.length / 4);
  const hierarchy = new Uint32Array(nodeCount * 60);
  const hierarchyFloats = new Float32Array(hierarchy.buffer);
  const roots: number[] = [];
  const parts: NativeLodGroup['parts'][number][] = [];

  for (let node = 0; node < nodeCount; node++) {
    roots.push(node);
    const nodeBase = node * 60;
    for (let child = 0; child < 4; child++) {
      const partIdx = node * 4 + child;
      if (partIdx >= leafRuns.length) {
        break;
      }
      const run = leafRuns[partIdx]!;
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      let sentinel = false;
      for (let i = 0; i < run.numClusters; i++) {
        const c = run.firstCluster + i;
        const loX = boxes[c * 8]!;
        const hiX = boxes[c * 8 + 4]!;
        if (loX > hiX) {
          sentinel = true;
          break;
        }
        minX = Math.min(minX, loX);
        minY = Math.min(minY, boxes[c * 8 + 1]!);
        minZ = Math.min(minZ, boxes[c * 8 + 2]!);
        maxX = Math.max(maxX, hiX);
        maxY = Math.max(maxY, boxes[c * 8 + 5]!);
        maxZ = Math.max(maxZ, boxes[c * 8 + 6]!);
      }
      const sphereOut = nodeBase + child * 4;
      const misc0Out = nodeBase + 16 + child * 4;
      const misc1Out = nodeBase + 32 + child * 4;
      if (sentinel) {
        hierarchyFloats[sphereOut + 3] = 1e6;
        hierarchyFloats[misc1Out] = -1;
      } else {
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const cz = (minZ + maxZ) * 0.5;
        const ex = maxX - cx;
        const ey = maxY - cy;
        const ez = maxZ - cz;
        const r = Math.hypot(ex, ey, ez);
        hierarchyFloats[sphereOut] = cx * 100;
        hierarchyFloats[sphereOut + 1] = cy * 100;
        hierarchyFloats[sphereOut + 2] = cz * 100;
        hierarchyFloats[sphereOut + 3] = r * 100;
        hierarchyFloats[misc0Out] = cx * 100;
        hierarchyFloats[misc0Out + 1] = cy * 100;
        hierarchyFloats[misc0Out + 2] = cz * 100;
        hierarchyFloats[misc1Out] = ex * 100;
        hierarchyFloats[misc1Out + 1] = ey * 100;
        hierarchyFloats[misc1Out + 2] = ez * 100;
      }
      // Binary16 minError = 0 in upper 16 bits and +Infinity maxParentError (0x7c00) in lower 16 bits.
      hierarchy[misc0Out + 3] = 0x00007c00;
      hierarchy[nodeBase + 48 + child * 3] = 0;
      hierarchy[nodeBase + 48 + child * 3 + 1] = (run.numClusters & 511) << 16;
      parts.push({
        page: 0,
        firstCluster: run.firstCluster,
        numClusters: run.numClusters,
        leafCounter: 0,
        locations: [node * 4 + child],
      });
    }
  }

  return {
    format: 'native-lod-directory-v2',
    engineCommit: '',
    resource: key,
    hierarchy,
    roots,
    rootReferences: [],
    pageRanges: [0, clusterCount],
    groups: [{ pages: [0], parts, parents: [] }],
    vertexCount: data.vertexCount,
    indexCount: data.triangleCount * 3,
    clusterLod,
    pages: [
      {
        byteLength: data.source.byteLength,
        dependencies: [],
        vertexBase: 0,
        indexBase: 0,
        vertexCount: data.vertexCount,
        triangleCount: data.triangleCount,
        clusters: pageRows,
      },
    ],
  };
}
