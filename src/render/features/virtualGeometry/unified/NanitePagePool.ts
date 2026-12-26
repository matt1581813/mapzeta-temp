import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { NativeGeometryData } from '../../../../shared/nanite/NativeGeometry.js';
import type { MznPrepackedPage } from '../../../../shared/nanite/MznFormat.js';
import { SlotFreelist } from './FreeSpanAllocator.js';
import {
  NANITE_CHUNK_BYTES,
  NANITE_CHUNK_WORDS,
  NANITE_CLUSTER_RECORD_WORDS,
  NANITE_INITIAL_CLUSTER_CAPACITY,
  computeBankGeometry,
  triangleBandIndex,
} from './NaniteLimits.js';
import type { NaniteBankGeometry, NaniteBankGeometryOptions } from './NaniteLimits.js';
import { NanitePageInstaller, planPageClusterPacks } from './NanitePageInstaller.js';

const BANK_GUARD_TAIL_BYTES = 16;

export interface NanitePoolPageOwner {
  onPageEvicted(pageKey: number): void;
}

export interface PlannedClusterPlacement {
  readonly localCluster: number;
  readonly bank: number;
  readonly chunkId: number;
  readonly chunkWordOffset: number;
  readonly normalWordOffset: number;
  readonly stripWordOffset: number;
  readonly indexDataWords: number;
  readonly totalWords: number;
  readonly forceF32: boolean;
  readonly hasIndices: boolean;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

export interface ReservedPage {
  readonly owner: NanitePoolPageOwner;
  readonly pageKey: number;
  readonly pageSlot: number;
  readonly pageVertexBase: number;
  readonly pageVertexCount: number;
  readonly chunkIds: Uint32Array;
  readonly clusterSlots: Uint32Array;
  readonly clusters: readonly PlannedClusterPlacement[];
  readonly byteLength: number;
  readonly forceF32: boolean;
  readonly clusterBounds: Float32Array | undefined;
  readonly cullMode: number;
  readonly blend: boolean;
}

export interface ResidentPageHandle {
  readonly owner: NanitePoolPageOwner;
  readonly pageKey: number;
  readonly pageSlot: number;
  readonly chunkIds: Uint32Array;
  readonly clusterSlots: Uint32Array;
  readonly clusters: readonly PlannedClusterPlacement[];
  readonly byteLength: number;
  readonly forceF32: boolean;
  pinCount: number;
}

export interface ResolvedVertexTarget {
  readonly bank: number;
  readonly clusterWordOffset: number;
  readonly localVertex: number;
}

export interface NanitePagePoolOptions extends NaniteBankGeometryOptions {
  /** Minimum feedback epochs a page must remain untouched before LRU eviction (default 2). */
  readonly coldEpochAge?: number;
  /** Skip eager GPU transcode compute shader compilation until encodeInstallBatch is used. */
  readonly deferInstaller?: boolean;
}

export interface NanitePageInstallOptions {
  readonly forceF32?: boolean;
  readonly clusterBounds?: Float32Array;
  readonly cullMode?: number;
  readonly blend?: boolean;
}

export interface CompactClusterUpload {
  readonly words: Uint32Array<ArrayBuffer>;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly cullMode?: 0 | 1 | 2;
  readonly blend?: boolean;
  /** Optional DAG LOD level (0..15) packed into ClusterRecord.packedBankCounts bits 21..24 for debug views. */
  readonly lodLevel?: number;
  /** Optional DAG page index (0..127) packed into ClusterRecord.packedBankCounts bits 25..31 for debug views. */
  readonly pageIndex?: number;
}

export interface NaniteInstallTransaction {
  settle(submitted: boolean): ResidentPageHandle | undefined;
}

export interface NaniteBatchInstallItem {
  readonly reserved: ReservedPage;
  readonly sourceBinding: GPUBufferBinding;
  readonly rawParameters: Uint32Array;
  readonly resolveExternalRef?: ((logicalVertex: number) => ResolvedVertexTarget | undefined) | undefined;
}

export interface NaniteBatchInstallTransaction {
  settle(submitted: boolean): (ResidentPageHandle | undefined)[];
}

export interface NanitePagePoolDiagnostics {
  readonly bankCount: number;
  readonly maxBanks: number;
  readonly bankBytes: number;
  readonly totalChunks: number;
  readonly usedChunks: number;
  readonly clusterCapacity: number;
  readonly usedClusters: number;
  readonly residentPages: number;
  readonly backingBytes: number;
  readonly evictions: number;
  readonly reclaimedBanks: number;
}

interface ChunkBankRecord {
  readonly index: number;
  readonly backing: ManagedBufferBacking;
  readonly buffer: GPUBuffer;
  readonly chunks: SlotFreelist;
  idleSinceMs: number;
  coldSinceMs: number;
}

interface PageEntry {
  handle: ResidentPageHandle;
  lruPrev: number;
  lruNext: number;
  inLru: boolean;
  lastTouchedEpoch: number;
}

/**
 * Compact 16 KiB sub-page chunk pool with lowest-bank-first placement, O(1) LRU eviction,
 * idle tail-bank reclamation for mobile budgets, and bit-packed UE5.9 strip GPU transcoding.
 */
export class NanitePagePool {
  readonly geometry: NaniteBankGeometry;
  bankRevision = 0;
  directoryRevision = 0;
  /** Monotonic revision bumped ONLY when clusterDirectoryBuffer GPUBuffer identity changes on growth. */
  directoryBackingRevision = 0;

  private readonly _banks: ChunkBankRecord[] = [];
  private readonly _clusterFreelist: SlotFreelist;
  private readonly _pageSlotFreelist: SlotFreelist;
  private readonly _pages: (PageEntry | undefined)[] = [];
  private readonly _activeReservations = new WeakSet<ReservedPage>();
  private _lruHead = -1;
  private _lruTail = -1;
  private _residentPageCount = 0;
  private _evictions = 0;
  private _reclaimedBanks = 0;
  private _currentEpoch = 0;
  private readonly _coldEpochAge: number;
  private readonly _featurePairScratch = new Uint32Array(2);
  private _destroyed = false;

  private _committedDirectoryBacking: ManagedBufferBacking;
  private _stagedDirectoryBacking: ManagedBufferBacking | undefined;
  private _exposedDirectoryBuffer: GPUBuffer;
  private _installer: NanitePageInstaller | undefined;
  private _installerPreparing: Promise<NanitePageInstaller> | undefined;

  private constructor(
    readonly backend: WebGPUBackend,
    geometry: NaniteBankGeometry,
    coldEpochAge: number,
    clusterDirectoryBacking: ManagedBufferBacking,
    installer: NanitePageInstaller | undefined
  ) {
    this.geometry = geometry;
    this._coldEpochAge = coldEpochAge;
    this._clusterFreelist = new SlotFreelist(NANITE_INITIAL_CLUSTER_CAPACITY);
    this._pageSlotFreelist = new SlotFreelist(4096);
    this._committedDirectoryBacking = clusterDirectoryBacking;
    this._exposedDirectoryBuffer = clusterDirectoryBacking.resource.resource!;
    this._installer = installer;
    for (let i = 0; i < geometry.initialBanks; i++) {
      this._materializeNextBank();
    }
  }

  static async create(backend: WebGPUBackend, options: NanitePagePoolOptions = {}): Promise<NanitePagePool> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NanitePagePool requires an initialized Backend buffer manager.');
    }
    const geometry = computeBankGeometry(backend.device.limits, options);
    const coldEpochAge =
      options.coldEpochAge !== undefined &&
      Number.isInteger(options.coldEpochAge) &&
      options.coldEpochAge >= 1
        ? options.coldEpochAge
        : 2;

    let installer: NanitePageInstaller | undefined;
    let clusterDirectoryBacking: ManagedBufferBacking | undefined;

    try {
      installer = options.deferInstaller === true ? undefined : await NanitePageInstaller.create(backend);
      const dirResult = manager.tryCreateBacking({
        label: 'nanite unified cluster directory',
        size: NANITE_INITIAL_CLUSTER_CAPACITY * NANITE_CLUSTER_RECORD_WORDS * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      });
      if ('reason' in dirResult) {
        throw new RangeError(
          `NanitePagePool backing rejected (nanite unified cluster directory): ${dirResult.reason}`,
          { cause: dirResult }
        );
      }
      clusterDirectoryBacking = dirResult;

      return new NanitePagePool(backend, geometry, coldEpochAge, clusterDirectoryBacking, installer);
    } catch (error) {
      if (clusterDirectoryBacking !== undefined) {
        manager.releaseBacking(clusterDirectoryBacking);
      }
      installer?.destroy();
      throw error;
    }
  }

  get banks(): readonly ChunkBankRecord[] {
    return this._banks;
  }

  get clusterDirectoryBuffer(): GPUBuffer {
    return this._exposedDirectoryBuffer;
  }

  get clusterCapacity(): number {
    return this._clusterFreelist.capacity;
  }

  get occupancyRatio(): number {
    const totalChunks = this.geometry.maxBanks * this.geometry.chunksPerBank;
    if (totalChunks <= 0) {
      return 0;
    }
    let usedChunks = 0;
    for (let i = 0; i < this._banks.length; i++) {
      usedChunks += this._banks[i]!.chunks.usedCount;
    }
    return usedChunks / totalChunks;
  }

  get diagnostics(): NanitePagePoolDiagnostics {
    let totalChunks = 0;
    let usedChunks = 0;
    for (const bank of this._banks) {
      totalChunks += bank.chunks.capacity;
      usedChunks += bank.chunks.usedCount;
    }
    return {
      bankCount: this._banks.length,
      maxBanks: this.geometry.maxBanks,
      bankBytes: this.geometry.bankBytes,
      totalChunks,
      usedChunks,
      clusterCapacity: this._clusterFreelist.capacity,
      usedClusters: this._clusterFreelist.usedCount,
      residentPages: this._residentPageCount,
      backingBytes: this._banks.length * this.geometry.bankBytes,
      evictions: this._evictions,
      reclaimedBanks: this._reclaimedBanks,
    };
  }

  /**
   * Plan compact sub-page chunks and reserve lowest-bank chunks + cluster slots.
   * Returns undefined without partial state if capacity cannot be satisfied after LRU eviction.
   */
  planAndReservePage(
    owner: NanitePoolPageOwner,
    pageKey: number,
    data: NativeGeometryData,
    pageVertexBase: number,
    options: NanitePageInstallOptions = {}
  ): ReservedPage | undefined {
    if (this._destroyed) {
      throw new Error('NanitePagePool is destroyed.');
    }
    const clusterCount = data.clusterCount;

    // 1. Compute per-cluster compact word footprint and pack greedily into 16 KiB chunks.
    const chunkPacks = planPageClusterPacks(data, options.forceF32 === true);

    // 2. Reserve chunks lowest-bank-first; materialize or evict unpinned LRU pages as needed.
    const neededChunks = chunkPacks.length;
    const allocatedChunkIds: number[] = [];
    const rollbackChunks = () => {
      for (const chunkId of allocatedChunkIds) {
        this._freeChunkId(chunkId);
      }
    };

    for (let i = 0; i < neededChunks; i++) {
      const chunkId = this._allocateChunkLowestFirst();
      if (chunkId === -1) {
        rollbackChunks();
        return undefined;
      }
      allocatedChunkIds.push(chunkId);
    }

    // 3. Reserve cluster directory slots and page slot (growing metadata tables if needed).
    try {
      while (this._clusterFreelist.freeCount < clusterCount) {
        this._growClusterDirectory();
      }
    } catch (error) {
      rollbackChunks();
      throw error;
    }
    const clusterSlots = new Uint32Array(clusterCount);
    let allocatedClusters = 0;
    for (let c = 0; c < clusterCount; c++) {
      const slot = this._clusterFreelist.allocateLowest();
      if (slot === -1) {
        for (let j = 0; j < allocatedClusters; j++) {
          this._clusterFreelist.free(clusterSlots[j]!);
        }
        rollbackChunks();
        return undefined;
      }
      clusterSlots[c] = slot;
      allocatedClusters++;
    }

    let pageSlot = this._pageSlotFreelist.allocateLowest();
    if (pageSlot === -1) {
      this._pageSlotFreelist.grow(this._pageSlotFreelist.capacity * 2);
      pageSlot = this._pageSlotFreelist.allocateLowest();
    }

    const placements: PlannedClusterPlacement[] = new Array(clusterCount);
    let pageForceF32 = false;
    for (let chunkIdx = 0; chunkIdx < chunkPacks.length; chunkIdx++) {
      const chunkId = allocatedChunkIds[chunkIdx]!;
      const bank = Math.floor(chunkId / this.geometry.chunksPerBank);
      const localChunk = chunkId % this.geometry.chunksPerBank;
      const chunkBaseWord = localChunk * NANITE_CHUNK_WORDS;
      for (const item of chunkPacks[chunkIdx]!) {
        pageForceF32 ||= item.forceF32;
        placements[item.localCluster] = {
          localCluster: item.localCluster,
          bank,
          chunkId,
          chunkWordOffset: chunkBaseWord + item.wordOffsetInChunk,
          normalWordOffset: item.normalWordOffset,
          stripWordOffset: item.stripWordOffset,
          indexDataWords: item.indexDataWords,
          totalWords: item.totalWords,
          forceF32: item.forceF32,
          hasIndices: item.hasIndices,
          vertexCount: item.vertexCount,
          triangleCount: item.triangleCount,
        };
      }
    }

    const reserved: ReservedPage = {
      owner,
      pageKey,
      pageSlot,
      pageVertexBase,
      pageVertexCount: data.vertexCount,
      chunkIds: Uint32Array.from(allocatedChunkIds),
      clusterSlots,
      clusters: placements,
      byteLength: neededChunks * NANITE_CHUNK_BYTES,
      forceF32: pageForceF32,
      clusterBounds: options.clusterBounds,
      cullMode: options.cullMode ?? 1,
      blend: options.blend ?? false,
    };
    this._activeReservations.add(reserved);
    return reserved;
  }

  /**
   * Encode single-page GPU transcoding, reference resolution, and ClusterRecord upload via encodeInstallBatch.
   */
  encodeInstall(
    encoder: GPUCommandEncoder,
    reserved: ReservedPage,
    sourceBinding: GPUBufferBinding,
    rawParameters: Uint32Array,
    resolveExternalRef?: (logicalVertex: number) => ResolvedVertexTarget | undefined
  ): NaniteInstallTransaction {
    const batchTx = this.encodeInstallBatch(encoder, [
      { reserved, sourceBinding, rawParameters, resolveExternalRef },
    ]);
    return {
      settle: (submitted: boolean): ResidentPageHandle | undefined => batchTx.settle(submitted)[0],
    };
  }

  /**
   * Coalesce multi-page GPU transcoding, intra/cross-bank reference resolution, and ClusterRecord writes
   * into one unified persistent staging upload (<=4 MiB ring) and 1 pass per stage.
   */
  encodeInstallBatch(
    encoder: GPUCommandEncoder,
    items: readonly NaniteBatchInstallItem[]
  ): NaniteBatchInstallTransaction {
    if (this._destroyed) {
      throw new Error('NanitePagePool is destroyed.');
    }
    if (items.length === 0) {
      let settled = false;
      return {
        settle: () => {
          if (settled) {
            throw new Error('NaniteBatchInstallTransaction already settled.');
          }
          settled = true;
          return [];
        },
      };
    }

    const manager = this.backend.buffers!;
    const stagedBacking = this._stagedDirectoryBacking;
    const committedBuf = this._committedDirectoryBacking.resource.resource!;
    const targetDirectoryBuffer =
      stagedBacking !== undefined ? stagedBacking.resource.resource! : committedBuf;

    if (stagedBacking !== undefined) {
      encoder.copyBufferToBuffer(committedBuf, 0, targetDirectoryBuffer, 0, committedBuf.size);
      this._setExposedDirectoryBuffer(targetDirectoryBuffer);
    }

    if (this._installer === undefined) {
      throw new Error(
        'NanitePagePool was created with deferInstaller; call ensureInstaller() before encodeInstallBatch.'
      );
    }

    let encoded;
    try {
      encoded = this._installer.encodeBatch(encoder, items, targetDirectoryBuffer, this._banks);
    } catch (error) {
      if (stagedBacking !== undefined && this._stagedDirectoryBacking === stagedBacking) {
        this._setExposedDirectoryBuffer(this._committedDirectoryBacking.resource.resource!);
      }
      for (const item of items) {
        this._rollbackReservation(item.reserved);
      }
      throw error;
    }

    let settled = false;
    return {
      settle: (submitted: boolean): (ResidentPageHandle | undefined)[] => {
        if (settled) {
          throw new Error('NaniteBatchInstallTransaction already settled.');
        }
        settled = true;
        encoded.releaseResources();
        if (!submitted) {
          if (stagedBacking !== undefined && this._stagedDirectoryBacking === stagedBacking) {
            this._setExposedDirectoryBuffer(this._committedDirectoryBacking.resource.resource!);
          }
          for (const item of items) {
            this._rollbackReservation(item.reserved);
          }
          return items.map(() => undefined);
        }
        if (stagedBacking !== undefined && this._stagedDirectoryBacking === stagedBacking) {
          manager.releaseBacking(this._committedDirectoryBacking);
          this._committedDirectoryBacking = stagedBacking;
          this._stagedDirectoryBacking = undefined;
          this._setExposedDirectoryBuffer(targetDirectoryBuffer);
        }
        const handles: ResidentPageHandle[] = new Array(items.length);
        for (let i = 0; i < items.length; i++) {
          const { reserved } = items[i]!;
          this._activeReservations.delete(reserved);
          const handle: ResidentPageHandle = {
            owner: reserved.owner,
            pageKey: reserved.pageKey,
            pageSlot: reserved.pageSlot,
            chunkIds: reserved.chunkIds,
            clusterSlots: reserved.clusterSlots,
            clusters: reserved.clusters,
            byteLength: reserved.byteLength,
            forceF32: reserved.forceF32,
            pinCount: 1,
          };
          this._pages[reserved.pageSlot] = {
            handle,
            lruPrev: -1,
            lruNext: -1,
            inLru: false,
            lastTouchedEpoch: this._currentEpoch > 0 ? this._currentEpoch : -1,
          };
          this._residentPageCount++;
          handles[i] = handle;
        }
        this.directoryRevision++;
        return handles;
      },
    };
  }

  /**
   * Directly pack and upload CPU-built compact clusters (including optional UV0 and raw triangles)
   * into the shared 16 KiB ChunkBank pool and clusterDirectory without Meshopt transcoding.
   */
  installCompactPage(
    owner: NanitePoolPageOwner,
    pageKey: number,
    clusters: readonly CompactClusterUpload[]
  ): ResidentPageHandle | undefined {
    if (this._destroyed) {
      throw new Error('NanitePagePool is destroyed.');
    }
    const clusterCount = clusters.length;
    if (clusterCount === 0) {
      throw new RangeError('installCompactPage requires at least 1 cluster.');
    }

    // Greedily pack pre-built clusters into 16 KiB chunks (4096 u32 words each).
    const chunkPacks: { localCluster: number; wordOffsetInChunk: number }[][] = [];
    let currentPack: { localCluster: number; wordOffsetInChunk: number }[] = [];
    let currentWords = 0;
    for (let c = 0; c < clusterCount; c++) {
      const len = clusters[c]!.words.length;
      if (len > NANITE_CHUNK_WORDS) {
        throw new RangeError(`Compact cluster ${c} (${len} words) exceeds 16 KiB chunk.`);
      }
      if (currentWords > 0 && currentWords + len > NANITE_CHUNK_WORDS) {
        chunkPacks.push(currentPack);
        currentPack = [];
        currentWords = 0;
      }
      currentPack.push({ localCluster: c, wordOffsetInChunk: currentWords });
      currentWords += len;
    }
    if (currentPack.length > 0) {
      chunkPacks.push(currentPack);
    }

    const allocatedChunkIds: number[] = [];
    const rollbackChunks = () => {
      for (const chunkId of allocatedChunkIds) {
        this._freeChunkId(chunkId);
      }
    };
    for (let i = 0; i < chunkPacks.length; i++) {
      const chunkId = this._allocateChunkLowestFirst();
      if (chunkId === -1) {
        rollbackChunks();
        return undefined;
      }
      allocatedChunkIds.push(chunkId);
    }

    try {
      while (this._clusterFreelist.freeCount < clusterCount) {
        this._growClusterDirectory();
      }
    } catch (error) {
      rollbackChunks();
      throw error;
    }

    const clusterSlots = new Uint32Array(clusterCount);
    let allocatedClusters = 0;
    for (let c = 0; c < clusterCount; c++) {
      const slot = this._clusterFreelist.allocateLowest();
      if (slot === -1) {
        for (let j = 0; j < allocatedClusters; j++) {
          this._clusterFreelist.free(clusterSlots[j]!);
        }
        rollbackChunks();
        return undefined;
      }
      clusterSlots[c] = slot;
      allocatedClusters++;
    }

    let pageSlot = this._pageSlotFreelist.allocateLowest();
    if (pageSlot === -1) {
      this._pageSlotFreelist.grow(this._pageSlotFreelist.capacity * 2);
      pageSlot = this._pageSlotFreelist.allocateLowest();
    }

    // Flush any pending directory growth copy synchronously via a one-shot encoder so queue writes stay ordered.
    if (this._stagedDirectoryBacking !== undefined) {
      const staged = this._stagedDirectoryBacking;
      const oldCommitted = this._committedDirectoryBacking;
      const oldBuf = oldCommitted.resource.resource;
      const nextBuf = staged.resource.resource!;
      if (oldBuf !== undefined) {
        const enc = this.backend.device.createCommandEncoder({ label: 'nanite compact dir grow' });
        enc.copyBufferToBuffer(oldBuf, 0, nextBuf, 0, oldBuf.size);
        this.backend.device.queue.submit([enc.finish()]);
      }
      this.backend.buffers!.releaseBacking(oldCommitted);
      this._committedDirectoryBacking = staged;
      this._stagedDirectoryBacking = undefined;
      this._setExposedDirectoryBuffer(nextBuf);
    }

    const queue = this.backend.device.queue;
    const placements: PlannedClusterPlacement[] = new Array(clusterCount);
    const dirRecordBuf = new ArrayBuffer(NANITE_CLUSTER_RECORD_WORDS * 4);
    const dirFloats = new Float32Array(dirRecordBuf);
    const dirWords = new Uint32Array(dirRecordBuf);
    const chunkScratch = new Uint32Array(NANITE_CHUNK_WORDS);

    for (let chunkIdx = 0; chunkIdx < chunkPacks.length; chunkIdx++) {
      const pack = chunkPacks[chunkIdx]!;
      const chunkId = allocatedChunkIds[chunkIdx]!;
      const bank = Math.floor(chunkId / this.geometry.chunksPerBank);
      const localChunk = chunkId % this.geometry.chunksPerBank;
      const chunkBaseWord = localChunk * NANITE_CHUNK_WORDS;
      const bankBuf = this._banks[bank]!.buffer;
      let usedChunkWords = 0;
      for (const item of pack) {
        const cl = clusters[item.localCluster]!;
        chunkScratch.set(cl.words, item.wordOffsetInChunk);
        usedChunkWords = Math.max(usedChunkWords, item.wordOffsetInChunk + cl.words.length);

        const absWordOffset = chunkBaseWord + item.wordOffsetInChunk;
        const normalWordOffset = cl.words[6]!;
        const stripWordOffset = cl.words[7]!;
        placements[item.localCluster] = {
          localCluster: item.localCluster,
          bank,
          chunkId,
          chunkWordOffset: absWordOffset,
          normalWordOffset,
          stripWordOffset,
          indexDataWords: cl.triangleCount,
          totalWords: cl.words.length,
          forceF32: true,
          hasIndices: true,
          vertexCount: cl.vertexCount,
          triangleCount: cl.triangleCount,
        };

        const cullMode = cl.cullMode ?? 0;
        const blendBit = cl.blend === true ? 1 : 0;
        const band = triangleBandIndex(cl.triangleCount);
        const lodLvl = (cl.lodLevel ?? 0) & 0xf;
        const rawPageIdx = cl.pageIndex ?? 0;
        const pageIdx = rawPageIdx === 0 ? 0 : (((rawPageIdx - 1) % 127) + 1) & 0x7f;
        const packedBankCounts =
          ((bank & 0xff) |
            ((cl.triangleCount & 0xff) << 8) |
            ((cullMode & 0x3) << 16) |
            (blendBit << 18) |
            ((band & 0x3) << 19) |
            (lodLvl << 21) |
            (pageIdx << 25)) >>>
          0;
        dirFloats[0] = cl.aabbMin[0];
        dirFloats[1] = cl.aabbMin[1];
        dirFloats[2] = cl.aabbMin[2];
        dirWords[3] = absWordOffset >>> 0;
        dirFloats[4] = cl.aabbMax[0];
        dirFloats[5] = cl.aabbMax[1];
        dirFloats[6] = cl.aabbMax[2];
        dirWords[7] = packedBankCounts;
        dirWords[8] = pageSlot >>> 0;
        dirWords[9] = item.localCluster >>> 0;
        dirWords[10] = 0;
        dirWords[11] = 0;
        queue.writeBuffer(
          this._committedDirectoryBacking.resource.resource!,
          clusterSlots[item.localCluster]! * NANITE_CLUSTER_RECORD_WORDS * 4,
          dirWords
        );
      }
      queue.writeBuffer(bankBuf, chunkBaseWord * 4, chunkScratch.subarray(0, usedChunkWords));
    }

    const handle: ResidentPageHandle = {
      owner,
      pageKey,
      pageSlot,
      chunkIds: Uint32Array.from(allocatedChunkIds),
      clusterSlots,
      clusters: placements,
      byteLength: chunkPacks.length * NANITE_CHUNK_BYTES,
      forceF32: true,
      pinCount: 1,
    };
    this._pages[pageSlot] = {
      handle,
      lruPrev: -1,
      lruNext: -1,
      inLru: false,
      lastTouchedEpoch: this._currentEpoch > 0 ? this._currentEpoch : -1,
    };
    this._residentPageCount++;
    this.directoryRevision++;
    return handle;
  }

  /**
   * Install a Resource-Worker-prepacked `MZN v1` page with coalesced `queue.writeBuffer` runs
   * for contiguous chunks and contiguous cluster-directory slots (eliminates per-cluster writeBuffer storms).
   */
  installPrepackedPage(
    owner: NanitePoolPageOwner,
    pageKey: number,
    page: MznPrepackedPage,
    options?: {
      readonly cullMode?: 0 | 1 | 2;
      readonly blend?: boolean;
    }
  ): ResidentPageHandle | undefined {
    if (this._destroyed) {
      throw new Error('NanitePagePool is destroyed.');
    }
    const { chunkCount, clusterCount } = page;
    if (chunkCount < 1 || clusterCount < 1) {
      return undefined;
    }

    const allocatedChunkIds: number[] = [];
    const rollbackChunks = () => {
      for (const cid of allocatedChunkIds) {
        this._freeChunkId(cid);
      }
    };
    for (let i = 0; i < chunkCount; i++) {
      const cid = this._allocateChunkLowestFirst();
      if (cid === -1) {
        rollbackChunks();
        return undefined;
      }
      allocatedChunkIds.push(cid);
    }

    try {
      while (this._clusterFreelist.freeCount < clusterCount) {
        this._growClusterDirectory();
      }
    } catch (error) {
      rollbackChunks();
      throw error;
    }

    const clusterSlots = new Uint32Array(clusterCount);
    let allocatedClusters = 0;
    for (let c = 0; c < clusterCount; c++) {
      const slot = this._clusterFreelist.allocateLowest();
      if (slot === -1) {
        for (let j = 0; j < allocatedClusters; j++) {
          this._clusterFreelist.free(clusterSlots[j]!);
        }
        rollbackChunks();
        return undefined;
      }
      clusterSlots[c] = slot;
      allocatedClusters++;
    }

    let pageSlot = this._pageSlotFreelist.allocateLowest();
    if (pageSlot === -1) {
      this._pageSlotFreelist.grow(this._pageSlotFreelist.capacity * 2);
      pageSlot = this._pageSlotFreelist.allocateLowest();
    }

    if (this._stagedDirectoryBacking !== undefined) {
      const staged = this._stagedDirectoryBacking;
      const oldCommitted = this._committedDirectoryBacking;
      const oldBuf = oldCommitted.resource.resource;
      const nextBuf = staged.resource.resource!;
      if (oldBuf !== undefined) {
        const enc = this.backend.device.createCommandEncoder({ label: 'nanite mzn dir grow' });
        enc.copyBufferToBuffer(oldBuf, 0, nextBuf, 0, oldBuf.size);
        this.backend.device.queue.submit([enc.finish()]);
      }
      this.backend.buffers!.releaseBacking(oldCommitted);
      this._committedDirectoryBacking = staged;
      this._stagedDirectoryBacking = undefined;
      this._setExposedDirectoryBuffer(nextBuf);
    }

    const queue = this.backend.device.queue;
    const chunksPerBank = this.geometry.chunksPerBank;

    // 1. Coalesce contiguous chunk allocations within the same bank into minimal writeBuffer calls.
    let ci = 0;
    while (ci < chunkCount) {
      const firstId = allocatedChunkIds[ci]!;
      const bank = Math.floor(firstId / chunksPerBank);
      const firstLocal = firstId % chunksPerBank;
      let runLen = 1;
      while (
        ci + runLen < chunkCount &&
        allocatedChunkIds[ci + runLen] === firstId + runLen &&
        Math.floor(allocatedChunkIds[ci + runLen]! / chunksPerBank) === bank
      ) {
        runLen++;
      }
      const bankBuf = this._banks[bank]!.buffer;
      const srcStartWord = ci * NANITE_CHUNK_WORDS;
      const lastUsed = page.chunkUsedWords[ci + runLen - 1] ?? NANITE_CHUNK_WORDS;
      const totalWords = (runLen - 1) * NANITE_CHUNK_WORDS + Math.min(NANITE_CHUNK_WORDS, lastUsed);
      if (totalWords > 0) {
        queue.writeBuffer(
          bankBuf,
          firstLocal * NANITE_CHUNK_BYTES,
          page.chunkWords.subarray(srcStartWord, srcStartWord + totalWords)
        );
      }
      ci += runLen;
    }

    // 2. Build all ClusterRecord rows into one staging buffer, then flush coalesced contiguous slot runs.
    const cullMode = options?.cullMode ?? 0;
    const blendBit = options?.blend === true ? 1 : 0;
    const rawPageIdx = page.localPageIndex;
    const dbgPageIdx = rawPageIdx === 0 ? 0 : (((rawPageIdx - 1) % 127) + 1) & 0x7f;

    const dirBuf = new ArrayBuffer(clusterCount * NANITE_CLUSTER_RECORD_WORDS * 4);
    const dirFloats = new Float32Array(dirBuf);
    const dirWords = new Uint32Array(dirBuf);
    const placements: PlannedClusterPlacement[] = new Array(clusterCount);

    for (let c = 0; c < clusterCount; c++) {
      const localChunkIdx = page.clusterChunkIndex[c]!;
      const wordOffsetInChunk = page.clusterWordOffset[c]!;
      const chunkId = allocatedChunkIds[localChunkIdx]!;
      const bank = Math.floor(chunkId / chunksPerBank);
      const localChunk = chunkId % chunksPerBank;
      const absWordOffset = localChunk * NANITE_CHUNK_WORDS + wordOffsetInChunk;
      const srcWordBase = localChunkIdx * NANITE_CHUNK_WORDS + wordOffsetInChunk;
      const normalWordOffset = page.chunkWords[srcWordBase + 6]!;
      const stripWordOffset = page.chunkWords[srcWordBase + 7]!;
      const vertexCount = page.clusterVertexCount[c]!;
      const triangleCount = page.clusterTriangleCount[c]!;
      const lodLvl = page.clusterLodLevel[c]! & 0xf;

      placements[c] = {
        localCluster: c,
        bank,
        chunkId,
        chunkWordOffset: absWordOffset,
        normalWordOffset,
        stripWordOffset,
        indexDataWords: triangleCount,
        totalWords: 0,
        forceF32: false,
        hasIndices: true,
        vertexCount,
        triangleCount,
      };

      const band = triangleBandIndex(triangleCount);
      const packedBankCounts =
        ((bank & 0xff) |
          ((triangleCount & 0xff) << 8) |
          ((cullMode & 0x3) << 16) |
          (blendBit << 18) |
          ((band & 0x3) << 19) |
          (lodLvl << 21) |
          (dbgPageIdx << 25)) >>>
        0;

      const bBase = c * 6;
      const rBase = c * NANITE_CLUSTER_RECORD_WORDS;
      dirFloats[rBase + 0] = page.clusterBounds[bBase + 0]!;
      dirFloats[rBase + 1] = page.clusterBounds[bBase + 1]!;
      dirFloats[rBase + 2] = page.clusterBounds[bBase + 2]!;
      dirWords[rBase + 3] = absWordOffset >>> 0;
      dirFloats[rBase + 4] = page.clusterBounds[bBase + 3]!;
      dirFloats[rBase + 5] = page.clusterBounds[bBase + 4]!;
      dirFloats[rBase + 6] = page.clusterBounds[bBase + 5]!;
      dirWords[rBase + 7] = packedBankCounts;
      dirWords[rBase + 8] = pageSlot >>> 0;
      dirWords[rBase + 9] = c >>> 0;
      dirWords[rBase + 10] = 0;
      dirWords[rBase + 11] = 0;
    }

    const dirGpuBuf = this._committedDirectoryBacking.resource.resource!;
    let si = 0;
    while (si < clusterCount) {
      const startSlot = clusterSlots[si]!;
      let runLen = 1;
      while (si + runLen < clusterCount && clusterSlots[si + runLen] === startSlot + runLen) {
        runLen++;
      }
      queue.writeBuffer(
        dirGpuBuf,
        startSlot * NANITE_CLUSTER_RECORD_WORDS * 4,
        dirWords.subarray(si * NANITE_CLUSTER_RECORD_WORDS, (si + runLen) * NANITE_CLUSTER_RECORD_WORDS)
      );
      si += runLen;
    }

    const handle: ResidentPageHandle = {
      owner,
      pageKey,
      pageSlot,
      chunkIds: Uint32Array.from(allocatedChunkIds),
      clusterSlots,
      clusters: placements,
      byteLength: chunkCount * NANITE_CHUNK_BYTES,
      forceF32: false,
      pinCount: 1,
    };
    this._pages[pageSlot] = {
      handle,
      lruPrev: -1,
      lruNext: -1,
      inLru: false,
      lastTouchedEpoch: this._currentEpoch > 0 ? this._currentEpoch : -1,
    };
    this._residentPageCount++;
    this.directoryRevision++;
    return handle;
  }

  pinPage(handle: ResidentPageHandle): void {
    const entry = this._requireLiveEntry(handle);
    if (handle.pinCount === 0 && entry.inLru) {
      this._unlinkLru(handle.pageSlot, entry);
    }
    handle.pinCount++;
  }

  unpinPage(handle: ResidentPageHandle): void {
    const entry = this._requireLiveEntry(handle);
    if (handle.pinCount === 0) {
      throw new Error('Cannot unpin Nanite page with pinCount === 0.');
    }
    handle.pinCount--;
    if (handle.pinCount === 0) {
      // If this page is already cold relative to the active epoch, prepend it to the LRU head so
      // eviction finds it in O(1) without getting stuck behind newer active-epoch entries.
      if (this._currentEpoch > 0 && entry.lastTouchedEpoch <= this._currentEpoch - this._coldEpochAge) {
        this._prependLruHead(handle.pageSlot, entry);
      } else {
        this._appendLruTail(handle.pageSlot, entry);
      }
    }
  }

  /** Return true iff at least one unpinned resident page is cold enough to be evicted under the current epoch. */
  hasEvictableColdPages(): boolean {
    if (this._destroyed) {
      return false;
    }
    let cursor = this._lruHead;
    const coldLimit = this._currentEpoch - this._coldEpochAge;
    while (cursor !== -1) {
      const entry = this._pages[cursor]!;
      if (this._currentEpoch === 0 || entry.lastTouchedEpoch <= coldLimit) {
        return true;
      }
      cursor = entry.lruNext;
    }
    return false;
  }

  /** Return total chunks held by unpinned cold pages currently eligible for LRU eviction. */
  coldEvictableChunkCount(): number {
    if (this._destroyed) {
      return 0;
    }
    let chunks = 0;
    let cursor = this._lruHead;
    const coldLimit = this._currentEpoch - this._coldEpochAge;
    while (cursor !== -1) {
      const entry = this._pages[cursor]!;
      if (this._currentEpoch === 0 || entry.lastTouchedEpoch <= coldLimit) {
        chunks += entry.handle.chunkIds.length;
      }
      cursor = entry.lruNext;
    }
    return chunks;
  }

  /** Advance the streaming feedback epoch so active viewport pages are protected against thrash eviction. */
  advanceEpoch(): number {
    this._currentEpoch++;
    return this._currentEpoch;
  }

  touchPage(handle: ResidentPageHandle): void {
    const entry = this._requireLiveEntry(handle);
    if (this._currentEpoch > 0) {
      entry.lastTouchedEpoch = this._currentEpoch;
    }
    const chunksPerBank = this.geometry.chunksPerBank;
    for (let i = 0; i < handle.chunkIds.length; i++) {
      const bank = this._banks[Math.floor(handle.chunkIds[i]! / chunksPerBank)];
      if (bank !== undefined) {
        bank.coldSinceMs = -1;
      }
    }
    if (handle.pinCount === 0 && entry.inLru) {
      this._unlinkLru(handle.pageSlot, entry);
      this._appendLruTail(handle.pageSlot, entry);
    }
  }

  releasePage(handle: ResidentPageHandle, force = false): void {
    const entry = this._requireLiveEntry(handle);
    if (!force && handle.pinCount > 0) {
      throw new Error('Cannot release pinned Nanite page without force=true.');
    }
    if (entry.inLru) {
      this._unlinkLru(handle.pageSlot, entry);
    }
    this._pages[handle.pageSlot] = undefined;
    this._residentPageCount--;
    this._pageSlotFreelist.free(handle.pageSlot);
    for (let i = 0; i < handle.clusterSlots.length; i++) {
      this._clusterFreelist.free(handle.clusterSlots[i]!);
    }
    for (let i = 0; i < handle.chunkIds.length; i++) {
      this._freeChunkId(handle.chunkIds[i]!);
    }
    handle.pinCount = 0;
  }

  /** Roll back a reserved page allocation that has not yet created an install transaction. */
  releaseReservation(reserved: ReservedPage): void {
    if (!this._destroyed) {
      this._rollbackReservation(reserved);
    }
  }

  /**
   * Release contiguous trailing empty (or cold-only unpinned) ChunkBanks past their idle cooldown
   * back to GpuBufferManager. Non-tail banks stay mapped so bank IDs remain stable without relocating live clusters.
   */
  reclaimIdleTailBanks(nowMs: number): number {
    if (this._destroyed) {
      return 0;
    }
    let reclaimed = 0;
    const manager = this.backend.buffers!;
    const chunksPerBank = this.geometry.chunksPerBank;
    const coldLimit = this._currentEpoch - this._coldEpochAge;
    while (this._banks.length > this.geometry.initialBanks) {
      const tailIndex = this._banks.length - 1;
      const tail = this._banks[tailIndex]!;
      if (tail.chunks.usedCount > 0) {
        if (this._currentEpoch <= 0) {
          break;
        }
        const tailChunkBase = tailIndex * chunksPerBank;
        const tailChunkEnd = tailChunkBase + chunksPerBank;
        let coldChunksInTail = 0;
        const tailVictims: ResidentPageHandle[] = [];
        let cursor = this._lruHead;
        while (cursor !== -1) {
          const entry = this._pages[cursor]!;
          cursor = entry.lruNext;
          if (entry.lastTouchedEpoch > coldLimit) {
            continue;
          }
          const chunkIds = entry.handle.chunkIds;
          let pageTailChunks = 0;
          for (let i = 0; i < chunkIds.length; i++) {
            const cid = chunkIds[i]!;
            if (cid >= tailChunkBase && cid < tailChunkEnd) {
              pageTailChunks++;
            }
          }
          if (pageTailChunks > 0) {
            coldChunksInTail += pageTailChunks;
            tailVictims.push(entry.handle);
          }
        }
        if (coldChunksInTail !== tail.chunks.usedCount) {
          tail.coldSinceMs = -1;
          break;
        }
        if (tail.coldSinceMs < 0) {
          tail.coldSinceMs = nowMs;
        }
        if (nowMs - tail.coldSinceMs < this.geometry.idleReclaimMs) {
          break;
        }
        for (let i = 0; i < tailVictims.length; i++) {
          const victim = tailVictims[i]!;
          if (this.isPageAlive(victim) && victim.pinCount === 0) {
            this.releasePage(victim);
            victim.owner.onPageEvicted(victim.pageKey);
            this._evictions++;
          }
        }
        if (tail.chunks.usedCount !== 0) {
          break;
        }
      } else {
        if (tail.idleSinceMs < 0 || nowMs - tail.idleSinceMs < this.geometry.idleReclaimMs) {
          break;
        }
      }
      this._banks.pop();
      manager.releaseBacking(tail.backing);
      reclaimed++;
      this._reclaimedBanks++;
      this.bankRevision++;
    }
    return reclaimed;
  }

  /** Lazily initialize the legacy GPU transcode installer when deferInstaller was requested. */
  async ensureInstaller(): Promise<NanitePageInstaller> {
    if (this._destroyed) {
      throw new Error('NanitePagePool is destroyed.');
    }
    if (this._installer !== undefined) {
      return this._installer;
    }
    this._installerPreparing ??= NanitePageInstaller.create(this.backend).catch((error) => {
      this._installerPreparing = undefined;
      throw error;
    });
    const installer = await this._installerPreparing;
    if (this._destroyed) {
      if (this._installer !== installer) {
        installer.destroy();
      }
      throw new Error('NanitePagePool is destroyed.');
    }
    this._installer = installer;
    return installer;
  }

  /** Diagnostic/test-only readback of the p21 fixed-point overflow counter, resetting it to zero. */
  async readOverflowCount(resetAfterRead = true): Promise<number> {
    if (this._installer === undefined) {
      return 0;
    }
    return await this._installer.readOverflowCount(resetAfterRead);
  }

  /** Return true iff this exact ResidentPageHandle is still live and owns its page/cluster slots. */
  isPageAlive(handle: ResidentPageHandle): boolean {
    return !this._destroyed && this._pages[handle.pageSlot]?.handle === handle;
  }

  /**
   * Update per-cluster on-demand MZFT feature binding metadata (reserved0/reserved1 at offset 40..48 B)
   * directly in the live clusterDirectory GPU buffer. When `ownerHandle` is supplied, writes are skipped
   * if that exact physical installation was already released/reused.
   */
  writeClusterFeatureBindings(
    entries: readonly {
      readonly slot: number;
      readonly featureMeta: number;
      readonly featureDataByteOffset: number;
    }[],
    ownerHandle?: ResidentPageHandle
  ): boolean {
    if (this._destroyed || entries.length === 0) {
      return false;
    }
    if (ownerHandle !== undefined && !this.isPageAlive(ownerHandle)) {
      return false;
    }
    const queue = this.backend.device.queue;
    const committedBuf = this._committedDirectoryBacking.resource.resource!;
    const committedBytes = committedBuf.size;
    const stagedBuf = this._stagedDirectoryBacking?.resource.resource;
    const cap = this._clusterFreelist.capacity;
    const pair = this._featurePairScratch;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.slot < 0 || entry.slot >= cap) {
        continue;
      }
      pair[0] = entry.featureMeta >>> 0;
      pair[1] = entry.featureDataByteOffset >>> 0;
      const byteOffset = entry.slot * NANITE_CLUSTER_RECORD_WORDS * 4 + 40;
      if (byteOffset + 8 <= committedBytes) {
        // Write to committedBuf so a pending copyBufferToBuffer(committed -> staged) propagates fresh MZFT
        // instead of overwriting staged writes, and rollback/non-install frames see the update immediately.
        queue.writeBuffer(committedBuf, byteOffset, pair);
      } else if (stagedBuf !== undefined) {
        queue.writeBuffer(stagedBuf, byteOffset, pair);
      }
    }
    return true;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    if (this._residentPageCount > 0) {
      throw new Error('All resident Nanite pages must be released before destroying NanitePagePool.');
    }
    this._destroyed = true;
    const manager = this.backend.buffers!;
    for (const bank of this._banks) {
      manager.releaseBacking(bank.backing);
    }
    this._banks.length = 0;
    if (this._stagedDirectoryBacking !== undefined) {
      manager.releaseBacking(this._stagedDirectoryBacking);
      this._stagedDirectoryBacking = undefined;
    }
    manager.releaseBacking(this._committedDirectoryBacking);
    this._installer?.destroy();
    this._installer = undefined;
  }

  private _requireLiveEntry(handle: ResidentPageHandle): PageEntry {
    const entry = this._pages[handle.pageSlot];
    if (entry === undefined || entry.handle !== handle) {
      throw new Error('Stale or foreign Nanite ResidentPageHandle.');
    }
    return entry;
  }

  private _rollbackReservation(reserved: ReservedPage): void {
    if (!this._activeReservations.delete(reserved)) {
      return;
    }
    this._pageSlotFreelist.free(reserved.pageSlot);
    for (let i = 0; i < reserved.clusterSlots.length; i++) {
      this._clusterFreelist.free(reserved.clusterSlots[i]!);
    }
    for (let i = 0; i < reserved.chunkIds.length; i++) {
      this._freeChunkId(reserved.chunkIds[i]!);
    }
  }

  private _allocateChunkLowestFirst(): number {
    for (let b = 0; b < this._banks.length; b++) {
      const bank = this._banks[b]!;
      const local = bank.chunks.allocateLowest();
      if (local !== -1) {
        bank.idleSinceMs = -1;
        bank.coldSinceMs = -1;
        return b * this.geometry.chunksPerBank + local;
      }
    }
    if (this._banks.length < this.geometry.maxBanks && this._materializeNextBank()) {
      const bank = this._banks[this._banks.length - 1]!;
      const local = bank.chunks.allocateLowest();
      if (local !== -1) {
        bank.idleSinceMs = -1;
        bank.coldSinceMs = -1;
        return bank.index * this.geometry.chunksPerBank + local;
      }
    }
    // Scan past active-epoch head entries to evict any cold unpinned pages (e.g. cold pages recently
    // unpinned or interleaved behind active pages), while protecting pages touched in the current or
    // immediately preceding feedback epoch against infinite pool thrashing.
    let cursor = this._lruHead;
    const coldLimit = this._currentEpoch - this._coldEpochAge;
    while (cursor !== -1) {
      const victimSlot = cursor;
      const victimEntry = this._pages[victimSlot]!;
      cursor = victimEntry.lruNext;
      if (this._currentEpoch > 0 && victimEntry.lastTouchedEpoch > coldLimit) {
        continue;
      }
      const victimHandle = victimEntry.handle;
      this.releasePage(victimHandle);
      victimHandle.owner.onPageEvicted(victimHandle.pageKey);
      this._evictions++;
      for (let b = 0; b < this._banks.length; b++) {
        const bank = this._banks[b]!;
        const local = bank.chunks.allocateLowest();
        if (local !== -1) {
          bank.idleSinceMs = -1;
          bank.coldSinceMs = -1;
          return b * this.geometry.chunksPerBank + local;
        }
      }
    }
    return -1;
  }

  private _freeChunkId(chunkId: number): void {
    const bankIndex = Math.floor(chunkId / this.geometry.chunksPerBank);
    const localChunk = chunkId % this.geometry.chunksPerBank;
    const bank = this._banks[bankIndex];
    if (bank === undefined) {
      throw new Error('ChunkBank missing for chunkId ' + chunkId);
    }
    bank.chunks.free(localChunk);
    if (bank.chunks.usedCount === 0) {
      bank.idleSinceMs = performance.now();
      bank.coldSinceMs = -1;
    }
  }

  private _materializeNextBank(): boolean {
    const manager = this.backend.buffers!;
    if (manager.availableBackingSlots < 1 || this._banks.length >= this.geometry.maxBanks) {
      return false;
    }
    const index = this._banks.length;
    const backing = manager.tryCreateBacking({
      label: 'nanite unified chunk bank ' + index,
      size: this.geometry.bankBytes + BANK_GUARD_TAIL_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    if ('reason' in backing) {
      return false;
    }
    this._banks.push({
      index,
      backing,
      buffer: backing.resource.resource!,
      chunks: new SlotFreelist(this.geometry.chunksPerBank),
      idleSinceMs: this.geometry.initialBanks > index ? -1 : performance.now(),
      coldSinceMs: -1,
    });
    this.bankRevision++;
    return true;
  }

  private _setExposedDirectoryBuffer(buf: GPUBuffer): void {
    if (this._exposedDirectoryBuffer !== buf) {
      this._exposedDirectoryBuffer = buf;
      this.directoryBackingRevision++;
    }
  }

  private _growClusterDirectory(): void {
    const oldCap = this._clusterFreelist.capacity;
    const newCap = oldCap * 2;
    const newBytes = newCap * NANITE_CLUSTER_RECORD_WORDS * 4;
    const limits = this.backend.device.limits;
    const maxStorageBytes = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
    if (newBytes > maxStorageBytes) {
      throw new RangeError(
        `Cluster directory growth (${newBytes} B) exceeds device storage binding limit (${maxStorageBytes} B).`
      );
    }
    const manager = this.backend.buffers!;
    const nextBacking = manager.tryCreateBacking({
      label: 'nanite unified cluster directory',
      size: newBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    if ('reason' in nextBacking) {
      throw new RangeError('Cluster directory growth rejected: ' + nextBacking.reason, {
        cause: nextBacking,
      });
    }
    if (this._stagedDirectoryBacking !== undefined) {
      manager.releaseBacking(this._stagedDirectoryBacking);
    }
    this._stagedDirectoryBacking = nextBacking;
    this._clusterFreelist.grow(newCap);
    this.directoryRevision++;
  }

  private _prependLruHead(pageSlot: number, entry: PageEntry): void {
    entry.lruPrev = -1;
    entry.lruNext = this._lruHead;
    entry.inLru = true;
    if (this._lruHead !== -1) {
      this._pages[this._lruHead]!.lruPrev = pageSlot;
    } else {
      this._lruTail = pageSlot;
    }
    this._lruHead = pageSlot;
  }

  private _appendLruTail(pageSlot: number, entry: PageEntry): void {
    entry.lruPrev = this._lruTail;
    entry.lruNext = -1;
    entry.inLru = true;
    if (this._lruTail !== -1) {
      this._pages[this._lruTail]!.lruNext = pageSlot;
    } else {
      this._lruHead = pageSlot;
    }
    this._lruTail = pageSlot;
  }

  private _unlinkLru(pageSlot: number, entry: PageEntry): void {
    const prev = entry.lruPrev;
    const next = entry.lruNext;
    if (prev !== -1) {
      this._pages[prev]!.lruNext = next;
    } else {
      this._lruHead = next;
    }
    if (next !== -1) {
      this._pages[next]!.lruPrev = prev;
    } else {
      this._lruTail = prev;
    }
    entry.lruPrev = -1;
    entry.lruNext = -1;
    entry.inLru = false;
  }
}
