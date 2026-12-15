import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { NativeGeometryData } from '../../../../shared/nanite/NativeGeometry.js';
import { SlotFreelist } from './FreeSpanAllocator.js';
import {
  NANITE_CHUNK_BYTES,
  NANITE_CHUNK_WORDS,
  NANITE_CLUSTER_FLAG_F32_POS,
  NANITE_CLUSTER_RECORD_WORDS,
  NANITE_INITIAL_CLUSTER_CAPACITY,
  computeBankGeometry,
  computeClusterLayout,
  countClusterStripRefs,
  estimateMaxClusterStripRefs,
  triangleBandIndex,
} from './NaniteLimits.js';
import type { NaniteBankGeometry, NaniteBankGeometryOptions } from './NaniteLimits.js';
import decodeCode from '../shaders/nativePageDecode.wgsl';
import transcodeCode from './shaders/naniteTranscode.wgsl';
import resolveSameCode from './shaders/naniteResolveRefsSame.wgsl';
import resolveCrossCode from './shaders/naniteResolveRefsCross.wgsl';

const BANK_GUARD_TAIL_BYTES = 16;
const STAGING_RING_SLOTS = 3;
const INITIAL_STAGING_SLOT_BYTES = 1024 * 1024;
const MAX_STAGING_SLOT_BYTES = 4 * 1024 * 1024;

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
}

export interface NanitePageInstallOptions {
  readonly forceF32?: boolean;
  readonly clusterBounds?: Float32Array;
  readonly cullMode?: number;
  readonly blend?: boolean;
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

interface StagingRingSlot {
  backing: ManagedBufferBacking | undefined;
  size: number;
  inUse: boolean;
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

  private _clusterDirectoryBacking: ManagedBufferBacking;
  private _clusterDirectoryBuffer: GPUBuffer;
  private _pendingOldDirectoryBackings: ManagedBufferBacking[] = [];
  private readonly _overflowBacking: ManagedBufferBacking;
  private readonly _overflowReadBacking: ManagedBufferBacking;
  private readonly _overflowBuffer: GPUBuffer;
  private readonly _stagingRing: StagingRingSlot[] = Array.from({ length: STAGING_RING_SLOTS }, () => ({
    backing: undefined,
    size: 0,
    inUse: false,
  }));
  private _stagingCursor = 0;
  private _stagingScratch = new ArrayBuffer(256 * 1024);

  private readonly _transcodeLayout: BindGroupLayoutRecord;
  private readonly _sameLayout: BindGroupLayoutRecord;
  private readonly _crossLayout: BindGroupLayoutRecord;
  private readonly _modules: ShaderModuleHandle[];
  private readonly _transcodePipeline: PipelineHandle<GPUComputePipeline>;
  private readonly _samePipeline: PipelineHandle<GPUComputePipeline>;
  private readonly _crossPipeline: PipelineHandle<GPUComputePipeline>;

  private constructor(
    readonly backend: WebGPUBackend,
    geometry: NaniteBankGeometry,
    coldEpochAge: number,
    clusterDirectoryBacking: ManagedBufferBacking,
    overflowBacking: ManagedBufferBacking,
    overflowReadBacking: ManagedBufferBacking,
    transcodeLayout: BindGroupLayoutRecord,
    sameLayout: BindGroupLayoutRecord,
    crossLayout: BindGroupLayoutRecord,
    modules: ShaderModuleHandle[],
    transcodePipeline: PipelineHandle<GPUComputePipeline>,
    samePipeline: PipelineHandle<GPUComputePipeline>,
    crossPipeline: PipelineHandle<GPUComputePipeline>
  ) {
    this.geometry = geometry;
    this._coldEpochAge = coldEpochAge;
    this._clusterFreelist = new SlotFreelist(NANITE_INITIAL_CLUSTER_CAPACITY);
    this._pageSlotFreelist = new SlotFreelist(4096);
    this._clusterDirectoryBacking = clusterDirectoryBacking;
    this._clusterDirectoryBuffer = clusterDirectoryBacking.resource.resource!;
    this._overflowBacking = overflowBacking;
    this._overflowReadBacking = overflowReadBacking;
    this._overflowBuffer = overflowBacking.resource.resource!;
    this._transcodeLayout = transcodeLayout;
    this._sameLayout = sameLayout;
    this._crossLayout = crossLayout;
    this._modules = modules;
    this._transcodePipeline = transcodePipeline;
    this._samePipeline = samePipeline;
    this._crossPipeline = crossPipeline;
    for (let i = 0; i < geometry.initialBanks; i++) {
      this._materializeNextBank();
    }
  }

  static async create(
    backend: WebGPUBackend,
    options: NanitePagePoolOptions = {}
  ): Promise<NanitePagePool> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NanitePagePool requires an initialized Backend buffer manager.');
    }
    const geometry = computeBankGeometry(backend.device.limits, options);
    const coldEpochAge =
      options.coldEpochAge !== undefined && Number.isInteger(options.coldEpochAge) && options.coldEpochAge >= 1
        ? options.coldEpochAge
        : 2;

    const modules: ShaderModuleHandle[] = [];
    const pipelines: PipelineHandle<GPUComputePipeline>[] = [];
    const backings: ManagedBufferBacking[] = [];

    const alloc = (label: string, size: number, usage: GPUBufferUsageFlags): ManagedBufferBacking => {
      const result = manager.tryCreateBacking({ label, size, usage });
      if ('reason' in result) {
        throw new RangeError(`NanitePagePool backing rejected (${label}): ${result.reason}`, {
          cause: result,
        });
      }
      backings.push(result);
      return result;
    };

    try {
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const storageEntries = (types: readonly GPUBufferBindingType[]): GPUBindGroupLayoutEntry[] =>
        types.map((type, binding) => ({
          binding,
          visibility: 4,
          buffer: { type },
        }));

      const transcodeLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: storageEntries(['read-only-storage', 'read-only-storage', 'storage']),
      });
      const sameLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: storageEntries(['read-only-storage', 'storage', 'storage']),
      });
      const crossLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: storageEntries(['read-only-storage', 'read-only-storage', 'storage', 'storage']),
      });

      const acquireModule = async (id: string, entryPoints: readonly string[], code: string) => {
        const handle = await backend.shaderCompiler.acquireModule({
          source: await createShaderSource({ id, stage: 'compute', entryPoints, code }),
        });
        modules.push(handle);
        return handle;
      };
      const acquireCompute = async (
        layoutRecord: BindGroupLayoutRecord,
        module: ShaderModuleHandle,
        entryPoint: string
      ) => {
        const pl = await backend.pipelineLayouts.getOrCreate([layoutRecord, empty, empty, empty]);
        const handle = await backend.pipelineCompiler.acquireCompute({
          layout: pl,
          compute: { module, entryPoint },
        });
        pipelines.push(handle);
        return handle;
      };

      const transcodeModule = await acquireModule(
        'naniteUnified.transcode',
        ['transcodeIndependent'],
        transcodeCode + decodeCode
      );
      const sameModule = await acquireModule(
        'naniteUnified.resolveSame',
        ['resolveSameBank'],
        resolveSameCode
      );
      const crossModule = await acquireModule(
        'naniteUnified.resolveCross',
        ['resolveCrossBank'],
        resolveCrossCode
      );

      const transcodePipeline = await acquireCompute(
        transcodeLayout,
        transcodeModule,
        'transcodeIndependent'
      );
      const samePipeline = await acquireCompute(sameLayout, sameModule, 'resolveSameBank');
      const crossPipeline = await acquireCompute(crossLayout, crossModule, 'resolveCrossBank');

      const clusterDirectoryBacking = alloc(
        'nanite unified cluster directory',
        NANITE_INITIAL_CLUSTER_CAPACITY * NANITE_CLUSTER_RECORD_WORDS * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
      const overflowBacking = alloc(
        'nanite unified p21 overflow counter',
        4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const overflowReadBacking = alloc(
        'nanite unified p21 overflow readback',
        4,
        GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      );

      return new NanitePagePool(
        backend,
        geometry,
        coldEpochAge,
        clusterDirectoryBacking,
        overflowBacking,
        overflowReadBacking,
        transcodeLayout,
        sameLayout,
        crossLayout,
        modules,
        transcodePipeline,
        samePipeline,
        crossPipeline
      );
    } catch (error) {
      for (const pipeline of pipelines) {
        backend.pipelineCompiler.release(pipeline);
      }
      for (const mod of modules) {
        backend.shaderCompiler.release(mod);
      }
      for (const backing of backings) {
        manager.releaseBacking(backing);
      }
      throw error;
    }
  }

  get banks(): readonly ChunkBankRecord[] {
    return this._banks;
  }

  get clusterDirectoryBuffer(): GPUBuffer {
    return this._clusterDirectoryBuffer;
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
    const rawParams = data.parameters;

    // 1. Compute per-cluster compact word footprint and pack greedily into 16 KiB chunks.
    const chunkPacks: {
      localCluster: number;
      wordOffsetInChunk: number;
      normalWordOffset: number;
      stripWordOffset: number;
      indexDataWords: number;
      totalWords: number;
      forceF32: boolean;
      hasIndices: boolean;
      vertexCount: number;
      triangleCount: number;
    }[][] = [];
    let currentPack: (typeof chunkPacks)[number] = [];
    let currentWords = 0;

    const sourceView =
      data.encoding === undefined
        ? ArrayBuffer.isView(data.source)
          ? new DataView(data.source.buffer, data.source.byteOffset, data.source.byteLength)
          : new DataView(data.source)
        : undefined;

    for (let c = 0; c < clusterCount; c++) {
      const base = c * 64;
      const vCount = rawParams[base]!;
      const tCount = rawParams[base + 1]!;
      const firstIndex = rawParams[base + 24]!;
      const hasIndices = firstIndex !== 0xffffffff && tCount > 0;
      const outTris = hasIndices ? tCount : 0;
      const bitsX = rawParams[base + 17]!;
      const bitsY = rawParams[base + 18]!;
      const bitsZ = rawParams[base + 19]!;
      const normBits = rawParams[base + 21]!;
      let stripRefCount = 0;
      if (hasIndices) {
        const stripByteOffset = rawParams[base + 2]!;
        const maskBytes = Math.ceil(outTris / 32) * 12;
        if (sourceView !== undefined && stripByteOffset + maskBytes <= sourceView.byteLength) {
          stripRefCount = countClusterStripRefs(sourceView, stripByteOffset, outTris);
        } else {
          stripRefCount = estimateMaxClusterStripRefs(rawParams[base + 4]!, outTris);
        }
      }
      const layout = computeClusterLayout(
        vCount,
        outTris,
        bitsX,
        bitsY,
        bitsZ,
        normBits,
        stripRefCount,
        options.forceF32 === true
      );
      if (layout.totalWords > NANITE_CHUNK_WORDS) {
        throw new RangeError('Compact cluster exceeds 16 KiB chunk capacity.');
      }
      if (currentWords > 0 && currentWords + layout.totalWords > NANITE_CHUNK_WORDS) {
        chunkPacks.push(currentPack);
        currentPack = [];
        currentWords = 0;
      }
      currentPack.push({
        localCluster: c,
        wordOffsetInChunk: currentWords,
        normalWordOffset: layout.normalWordOffset,
        stripWordOffset: layout.stripWordOffset,
        indexDataWords: layout.indexDataWords,
        totalWords: layout.totalWords,
        forceF32: layout.forceF32,
        hasIndices,
        vertexCount: vCount,
        triangleCount: outTris,
      });
      currentWords += layout.totalWords;
    }
    if (currentPack.length > 0) {
      chunkPacks.push(currentPack);
    }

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

    const temporaryBackings: ManagedBufferBacking[] = [];
    const manager = this.backend.buffers!;
    const oldPendingBackings = this._pendingOldDirectoryBackings;
    this._pendingOldDirectoryBackings = [];

    for (const old of oldPendingBackings) {
      const oldBuf = old.resource.resource;
      if (oldBuf !== undefined) {
        encoder.copyBufferToBuffer(oldBuf, 0, this._clusterDirectoryBuffer, 0, oldBuf.size);
      }
    }

    const align = this.backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

    const dirChunks: {
      readonly reserved: ReservedPage;
      readonly offset: number;
      readonly clusterCount: number;
    }[] = [];
    const transcodeGroups = new Map<
      GPUBuffer,
      Map<
        number,
        {
          readonly sourceOffset: number;
          readonly sourceBound: number;
          readonly rawParameters: Uint32Array;
          readonly placement: PlannedClusterPlacement;
        }[]
      >
    >();
    const sameBankTasks = new Map<number, number[]>();
    const crossBankTasks = new Map<string, { srcBank: number; dstBank: number; words: number[] }>();

    let stagingBytes = 0;

    for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
      const { reserved, sourceBinding, rawParameters, resolveExternalRef } = items[itemIdx]!;
      const clusterCount = reserved.clusters.length;
      const dirOffset = alignBytes(stagingBytes);
      const dirSize = clusterCount * NANITE_CLUSTER_RECORD_WORDS * 4;
      stagingBytes = dirOffset + dirSize;
      dirChunks.push({ reserved, offset: dirOffset, clusterCount });

      const sourceBuffer = sourceBinding.buffer;
      const sourceOffset = sourceBinding.offset ?? 0;
      const sourceSize = sourceBinding.size ?? Math.max(0, sourceBuffer.size - sourceOffset);
      const sourceBound = (sourceOffset + sourceSize) >>> 0;

      let bankMap = transcodeGroups.get(sourceBuffer);
      if (bankMap === undefined) {
        bankMap = new Map();
        transcodeGroups.set(sourceBuffer, bankMap);
      }
      for (let c = 0; c < clusterCount; c++) {
        const placement = reserved.clusters[c]!;
        let list = bankMap.get(placement.bank);
        if (list === undefined) {
          list = [];
          bankMap.set(placement.bank, list);
        }
        list.push({ sourceOffset, sourceBound, rawParameters, placement });
      }

      const table = rawParameters[37]!;
      if (table !== clusterCount * 64) {
        throw new RangeError('Unexpected parameter reference table offset.');
      }

      const clusterPageLocalStart = new Uint32Array(clusterCount);
      let monotonic = true;
      for (let c = 0; c < clusterCount; c++) {
        const start = rawParameters[c * 64 + 23]! - reserved.pageVertexBase;
        clusterPageLocalStart[c] = start;
        if (c > 0 && start < clusterPageLocalStart[c - 1]!) {
          monotonic = false;
        }
      }

      for (let c = 0; c < clusterCount; c++) {
        const dst = reserved.clusters[c]!;
        const refCount = rawParameters[c * 64 + 25]!;
        if (refCount === 0) {
          continue;
        }
        const dstStart = clusterPageLocalStart[c]!;
        for (let localV = 0; localV < dst.vertexCount; localV++) {
          const pageLocalV = dstStart + localV;
          const expectedLogical = reserved.pageVertexBase + pageLocalV;
          const targetLogical = rawParameters[table + pageLocalV]!;
          if (targetLogical === expectedLogical) {
            continue;
          }

          let srcBank: number;
          let srcWordOffset: number;
          let srcLocalV: number;

          if (
            targetLogical >= reserved.pageVertexBase &&
            targetLogical < reserved.pageVertexBase + reserved.pageVertexCount
          ) {
            const targetInPage = targetLogical - reserved.pageVertexBase;
            let found = -1;
            if (monotonic && clusterCount > 0) {
              let lo = 0;
              let hi = clusterCount - 1;
              while (lo <= hi) {
                const mid = (lo + hi) >>> 1;
                const s = clusterPageLocalStart[mid]!;
                if (targetInPage < s) {
                  hi = mid - 1;
                } else if (targetInPage >= s + reserved.clusters[mid]!.vertexCount) {
                  lo = mid + 1;
                } else {
                  found = mid;
                  break;
                }
              }
            } else {
              for (let k = 0; k < clusterCount; k++) {
                const s = clusterPageLocalStart[k]!;
                if (targetInPage >= s && targetInPage < s + reserved.clusters[k]!.vertexCount) {
                  found = k;
                  break;
                }
              }
            }
            if (found === -1) {
              throw new Error('Intra-page reference target falls outside page clusters.');
            }
            const srcPlacement = reserved.clusters[found]!;
            srcBank = srcPlacement.bank;
            srcWordOffset = srcPlacement.chunkWordOffset;
            srcLocalV = targetInPage - clusterPageLocalStart[found]!;
          } else {
            const resolved = resolveExternalRef?.(targetLogical);
            if (resolved === undefined) {
              throw new Error(`Missing cross-page reference target for logical vertex ${targetLogical}.`);
            }
            srcBank = resolved.bank;
            srcWordOffset = resolved.clusterWordOffset;
            srcLocalV = resolved.localVertex;
          }

          if (srcBank === dst.bank) {
            let words = sameBankTasks.get(dst.bank);
            if (words === undefined) {
              words = [];
              sameBankTasks.set(dst.bank, words);
            }
            words.push(dst.chunkWordOffset, localV, srcWordOffset, srcLocalV);
          } else {
            const key = `${srcBank}:${dst.bank}`;
            let entry = crossBankTasks.get(key);
            if (entry === undefined) {
              entry = { srcBank, dstBank: dst.bank, words: [] };
              crossBankTasks.set(key, entry);
            }
            entry.words.push(dst.chunkWordOffset, localV, srcWordOffset, srcLocalV);
          }
        }
      }
    }

    const bankParamSlices: {
      readonly sourceBuffer: GPUBuffer;
      readonly bank: number;
      readonly offset: number;
      readonly size: number;
      readonly entries: {
        readonly sourceOffset: number;
        readonly sourceBound: number;
        readonly rawParameters: Uint32Array;
        readonly placement: PlannedClusterPlacement;
      }[];
    }[] = [];
    for (const [sourceBuffer, bankMap] of transcodeGroups) {
      for (const [bank, entries] of bankMap) {
        const offset = alignBytes(stagingBytes);
        const size = entries.length * 64 * 4;
        bankParamSlices.push({ sourceBuffer, bank, offset, size, entries });
        stagingBytes = offset + size;
      }
    }

    const sameSlices: { bank: number; offset: number; size: number; count: number; words: number[] }[] = [];
    for (const [bank, words] of sameBankTasks) {
      const offset = alignBytes(stagingBytes);
      const size = words.length * 4;
      sameSlices.push({ bank, offset, size, count: words.length / 4, words });
      stagingBytes = offset + size;
    }

    const crossSlices: {
      srcBank: number;
      dstBank: number;
      offset: number;
      size: number;
      count: number;
      words: number[];
    }[] = [];
    for (const entry of crossBankTasks.values()) {
      const offset = alignBytes(stagingBytes);
      const size = entry.words.length * 4;
      crossSlices.push({ ...entry, offset, size, count: entry.words.length / 4 });
      stagingBytes = offset + size;
    }

    const alignedStagingBytes = Math.ceil(Math.max(256, stagingBytes) / 4) * 4;
    let ringSlot: StagingRingSlot | undefined;
    if (alignedStagingBytes <= MAX_STAGING_SLOT_BYTES) {
      for (let i = 0; i < this._stagingRing.length; i++) {
        const idx = (this._stagingCursor + i) % this._stagingRing.length;
        const candidate = this._stagingRing[idx]!;
        if (!candidate.inUse) {
          ringSlot = candidate;
          this._stagingCursor = (idx + 1) % this._stagingRing.length;
          break;
        }
      }
    }

    let stagingBuffer: GPUBuffer;
    if (ringSlot !== undefined) {
      const neededSlotSize = _growPow2Clamped(
        Math.max(INITIAL_STAGING_SLOT_BYTES, alignedStagingBytes),
        MAX_STAGING_SLOT_BYTES
      );
      if (ringSlot.backing === undefined || ringSlot.size < neededSlotSize) {
        const nextBackingRes = manager.tryCreateBacking({
          label: 'nanite unified persistent transcode staging',
          size: neededSlotSize,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
        });
        if ('reason' in nextBackingRes) {
          ringSlot = undefined;
        } else {
          if (ringSlot.backing !== undefined) {
            manager.releaseBacking(ringSlot.backing);
          }
          ringSlot.backing = nextBackingRes;
          ringSlot.size = neededSlotSize;
        }
      }
    }

    if (ringSlot !== undefined && ringSlot.backing !== undefined) {
      if (this._stagingScratch.byteLength < alignedStagingBytes) {
        this._stagingScratch = new ArrayBuffer(alignedStagingBytes);
      }
      stagingBuffer = ringSlot.backing.resource.resource!;
      this._populateStagingBytes(this._stagingScratch, dirChunks, bankParamSlices, sameSlices, crossSlices);
      ringSlot.inUse = true;
      this.backend.device.queue.writeBuffer(stagingBuffer, 0, this._stagingScratch, 0, alignedStagingBytes);
    } else {
      const stagingBackingResult = manager.tryCreateBacking({
        label: 'nanite unified transcode staging',
        size: alignedStagingBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true,
      });
      if ('reason' in stagingBackingResult) {
        if (oldPendingBackings.length > 0) {
          this._pendingOldDirectoryBackings.unshift(...oldPendingBackings);
        }
        for (const item of items) {
          this._rollbackReservation(item.reserved);
        }
        throw new RangeError(`Staging backing rejected: ${stagingBackingResult.reason}`, {
          cause: stagingBackingResult,
        });
      }
      temporaryBackings.push(stagingBackingResult);
      stagingBuffer = stagingBackingResult.resource.resource!;
      const mapped = stagingBuffer.getMappedRange();
      try {
        this._populateStagingBytes(mapped, dirChunks, bankParamSlices, sameSlices, crossSlices);
      } catch (error) {
        stagingBuffer.unmap();
        for (const backing of temporaryBackings) {
          manager.releaseBacking(backing);
        }
        if (oldPendingBackings.length > 0) {
          this._pendingOldDirectoryBackings.unshift(...oldPendingBackings);
        }
        for (const item of items) {
          this._rollbackReservation(item.reserved);
        }
        throw error;
      }
      stagingBuffer.unmap();
    }

    const rowBytes = NANITE_CLUSTER_RECORD_WORDS * 4;
    for (let d = 0; d < dirChunks.length; d++) {
      const chunk = dirChunks[d]!;
      let runStart = 0;
      while (runStart < chunk.clusterCount) {
        let runEnd = runStart + 1;
        while (
          runEnd < chunk.clusterCount &&
          chunk.reserved.clusterSlots[runEnd]! === chunk.reserved.clusterSlots[runEnd - 1]! + 1
        ) {
          runEnd++;
        }
        encoder.copyBufferToBuffer(
          stagingBuffer,
          chunk.offset + runStart * rowBytes,
          this._clusterDirectoryBuffer,
          chunk.reserved.clusterSlots[runStart]! * rowBytes,
          (runEnd - runStart) * rowBytes
        );
        runStart = runEnd;
      }
    }

    const device = this.backend.device;
    const maxWg = device.limits.maxComputeWorkgroupsPerDimension;
    if (bankParamSlices.length > 0) {
      const transcodePass = encoder.beginComputePass({ label: 'nanite.pageTranscode' });
      transcodePass.setPipeline(this._transcodePipeline.pipeline!);
      for (const slice of bankParamSlices) {
        const bankRecord = this._banks[slice.bank]!;
        const group = device.createBindGroup({
          label: 'nanite transcode bank ' + slice.bank,
          layout: this._transcodeLayout.layout,
          entries: [
            { binding: 0, resource: { buffer: slice.sourceBuffer } },
            { binding: 1, resource: { buffer: stagingBuffer, offset: slice.offset, size: slice.size } },
            { binding: 2, resource: { buffer: bankRecord.buffer } },
          ],
        });
        transcodePass.setBindGroup(0, group);
        const count = slice.entries.length;
        const wx = Math.min(count, maxWg);
        const wy = Math.ceil(count / wx);
        transcodePass.dispatchWorkgroups(wx, wy);
      }
      transcodePass.end();
    }

    if (sameSlices.length > 0 || crossSlices.length > 0) {
      const refPass = encoder.beginComputePass({ label: 'nanite.pageResolveRefs' });
      if (sameSlices.length > 0) {
        refPass.setPipeline(this._samePipeline.pipeline!);
        for (const slice of sameSlices) {
          const bankRecord = this._banks[slice.bank]!;
          const group = device.createBindGroup({
            label: 'nanite same-bank refs ' + slice.bank,
            layout: this._sameLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: stagingBuffer, offset: slice.offset, size: slice.size } },
              { binding: 1, resource: { buffer: bankRecord.buffer } },
              { binding: 2, resource: { buffer: this._overflowBuffer } },
            ],
          });
          refPass.setBindGroup(0, group);
          const groups = Math.ceil(slice.count / 64);
          const wx = Math.min(groups, maxWg);
          const wy = Math.ceil(groups / wx);
          refPass.dispatchWorkgroups(wx, wy);
        }
      }

      if (crossSlices.length > 0) {
        refPass.setPipeline(this._crossPipeline.pipeline!);
        for (const slice of crossSlices) {
          const srcRecord = this._banks[slice.srcBank]!;
          const dstRecord = this._banks[slice.dstBank]!;
          const group = device.createBindGroup({
            label: `nanite cross-bank refs ${slice.srcBank}->${slice.dstBank}`,
            layout: this._crossLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: stagingBuffer, offset: slice.offset, size: slice.size } },
              { binding: 1, resource: { buffer: srcRecord.buffer } },
              { binding: 2, resource: { buffer: dstRecord.buffer } },
              { binding: 3, resource: { buffer: this._overflowBuffer } },
            ],
          });
          refPass.setBindGroup(0, group);
          const groups = Math.ceil(slice.count / 64);
          const wx = Math.min(groups, maxWg);
          const wy = Math.ceil(groups / wx);
          refPass.dispatchWorkgroups(wx, wy);
        }
      }
      refPass.end();
    }

    let settled = false;
    return {
      settle: (submitted: boolean): (ResidentPageHandle | undefined)[] => {
        if (settled) {
          throw new Error('NaniteBatchInstallTransaction already settled.');
        }
        settled = true;
        if (ringSlot !== undefined) {
          ringSlot.inUse = false;
        }
        for (const backing of temporaryBackings) {
          manager.releaseBacking(backing);
        }
        if (!submitted) {
          if (oldPendingBackings.length > 0) {
            this._pendingOldDirectoryBackings.unshift(...oldPendingBackings);
          }
          for (const item of items) {
            this._rollbackReservation(item.reserved);
          }
          return items.map(() => undefined);
        }
        for (const old of oldPendingBackings) {
          manager.releaseBacking(old);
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

  private _populateStagingBytes(
    target: ArrayBuffer,
    dirChunks: readonly {
      readonly reserved: ReservedPage;
      readonly offset: number;
      readonly clusterCount: number;
    }[],
    bankParamSlices: readonly {
      readonly offset: number;
      readonly entries: readonly {
        readonly sourceOffset: number;
        readonly sourceBound: number;
        readonly rawParameters: Uint32Array;
        readonly placement: PlannedClusterPlacement;
      }[];
    }[],
    sameSlices: readonly { offset: number; words: number[] }[],
    crossSlices: readonly { offset: number; words: number[] }[]
  ): void {
    for (let d = 0; d < dirChunks.length; d++) {
      const { reserved, offset, clusterCount } = dirChunks[d]!;
      const dirFloats = new Float32Array(target, offset, clusterCount * NANITE_CLUSTER_RECORD_WORDS);
      const dirWords = new Uint32Array(target, offset, clusterCount * NANITE_CLUSTER_RECORD_WORDS);
      for (let c = 0; c < clusterCount; c++) {
        const item = reserved.clusters[c]!;
        const wBase = c * NANITE_CLUSTER_RECORD_WORDS;
        if (reserved.clusterBounds !== undefined) {
          const b = c * 8;
          dirFloats[wBase] = reserved.clusterBounds[b]!;
          dirFloats[wBase + 1] = reserved.clusterBounds[b + 1]!;
          dirFloats[wBase + 2] = reserved.clusterBounds[b + 2]!;
          dirFloats[wBase + 4] = reserved.clusterBounds[b + 4]!;
          dirFloats[wBase + 5] = reserved.clusterBounds[b + 5]!;
          dirFloats[wBase + 6] = reserved.clusterBounds[b + 6]!;
        }
        dirWords[wBase + 3] = item.chunkWordOffset;
        const band = triangleBandIndex(item.triangleCount);
        dirWords[wBase + 7] =
          ((item.bank & 0xff) |
            ((item.triangleCount & 0xff) << 8) |
            ((reserved.cullMode & 0x3) << 16) |
            ((reserved.blend ? 1 : 0) << 18) |
            ((band & 0x3) << 19)) >>>
          0;
        dirWords[wBase + 8] = reserved.pageSlot;
        dirWords[wBase + 9] = item.localCluster;
        // Explicitly zero featureMeta / featureDataByteOffset so reused staging bytes never leak stale feature bits.
        dirWords[wBase + 10] = 0;
        dirWords[wBase + 11] = 0;
      }
    }

    for (let s = 0; s < bankParamSlices.length; s++) {
      const slice = bankParamSlices[s]!;
      const view = new Uint32Array(target, slice.offset, slice.entries.length * 64);
      for (let i = 0; i < slice.entries.length; i++) {
        const { sourceOffset, sourceBound, rawParameters, placement } = slice.entries[i]!;
        const srcBase = placement.localCluster * 64;
        const dstBase = i * 64;
        view.set(rawParameters.subarray(srcBase, srcBase + 64), dstBase);
        if (sourceOffset !== 0) {
          if (placement.hasIndices) {
            view[dstBase + 2] = (view[dstBase + 2]! + sourceOffset) >>> 0;
            view[dstBase + 3] = (view[dstBase + 3]! + sourceOffset) >>> 0;
          }
          if (view[dstBase + 9]! > 0) {
            view[dstBase + 6] = (view[dstBase + 6]! + sourceOffset) >>> 0;
            view[dstBase + 7] = (view[dstBase + 7]! + sourceOffset) >>> 0;
            view[dstBase + 8] = (view[dstBase + 8]! + sourceOffset) >>> 0;
          }
          if (view[dstBase + 13]! > 0) {
            view[dstBase + 10] = (view[dstBase + 10]! + sourceOffset) >>> 0;
            view[dstBase + 11] = (view[dstBase + 11]! + sourceOffset) >>> 0;
            view[dstBase + 12] = (view[dstBase + 12]! + sourceOffset) >>> 0;
          }
          if (placement.vertexCount > 0) {
            view[dstBase + 22] = (view[dstBase + 22]! + sourceOffset) >>> 0;
          }
        }
        view[dstBase + 32] = placement.chunkWordOffset;
        view[dstBase + 33] = placement.forceF32 ? NANITE_CLUSTER_FLAG_F32_POS : 0;
        view[dstBase + 34] = placement.normalWordOffset;
        view[dstBase + 35] = placement.stripWordOffset;
        view[dstBase + 36] = placement.hasIndices ? placement.indexDataWords : 0;
        view[dstBase + 37] = sourceBound;
      }
    }

    for (let i = 0; i < sameSlices.length; i++) {
      const slice = sameSlices[i]!;
      new Uint32Array(target, slice.offset, slice.words.length).set(slice.words);
    }
    for (let i = 0; i < crossSlices.length; i++) {
      const slice = crossSlices[i]!;
      new Uint32Array(target, slice.offset, slice.words.length).set(slice.words);
    }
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
   * Release contiguous trailing empty ChunkBanks past their idle cooldown back to GpuBufferManager.
   * Non-tail empty banks stay mapped so bank IDs remain stable without relocating live clusters.
   */
  reclaimIdleTailBanks(nowMs: number): number {
    if (this._destroyed) {
      return 0;
    }
    let reclaimed = 0;
    const manager = this.backend.buffers!;
    while (this._banks.length > this.geometry.initialBanks) {
      const tail = this._banks[this._banks.length - 1]!;
      if (tail.chunks.usedCount !== 0 || tail.idleSinceMs < 0) {
        break;
      }
      if (nowMs - tail.idleSinceMs < this.geometry.idleReclaimMs) {
        break;
      }
      this._banks.pop();
      manager.releaseBacking(tail.backing);
      reclaimed++;
      this._reclaimedBanks++;
      this.bankRevision++;
    }
    return reclaimed;
  }

  /** Diagnostic/test-only readback of the p21 fixed-point overflow counter, resetting it to zero. */
  async readOverflowCount(resetAfterRead = true): Promise<number> {
    const encoder = this.backend.device.createCommandEncoder({ label: 'nanite overflow readback' });
    const readBuf = this._overflowReadBacking.resource.resource!;
    encoder.copyBufferToBuffer(this._overflowBuffer, 0, readBuf, 0, 4);
    if (resetAfterRead) {
      encoder.clearBuffer(this._overflowBuffer, 0, 4);
    }
    this.backend.device.queue.submit([encoder.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ, 0, 4);
    try {
      return new Uint32Array(readBuf.getMappedRange(0, 4))[0]!;
    } finally {
      readBuf.unmap();
    }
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
    const buf = this._clusterDirectoryBuffer;
    const cap = this._clusterFreelist.capacity;
    const pair = this._featurePairScratch;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.slot < 0 || entry.slot >= cap) {
        continue;
      }
      pair[0] = entry.featureMeta >>> 0;
      pair[1] = entry.featureDataByteOffset >>> 0;
      queue.writeBuffer(buf, entry.slot * NANITE_CLUSTER_RECORD_WORDS * 4 + 40, pair);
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
    for (const old of this._pendingOldDirectoryBackings) {
      manager.releaseBacking(old);
    }
    this._pendingOldDirectoryBackings.length = 0;
    manager.releaseBacking(this._clusterDirectoryBacking);
    manager.releaseBacking(this._overflowBacking);
    manager.releaseBacking(this._overflowReadBacking);
    for (const slot of this._stagingRing) {
      if (slot.backing !== undefined) {
        manager.releaseBacking(slot.backing);
        slot.backing = undefined;
        slot.size = 0;
        slot.inUse = false;
      }
    }
    this.backend.pipelineCompiler.release(this._transcodePipeline);
    this.backend.pipelineCompiler.release(this._samePipeline);
    this.backend.pipelineCompiler.release(this._crossPipeline);
    for (const mod of this._modules) {
      this.backend.shaderCompiler.release(mod);
    }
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
        return b * this.geometry.chunksPerBank + local;
      }
    }
    if (this._banks.length < this.geometry.maxBanks && this._materializeNextBank()) {
      const bank = this._banks[this._banks.length - 1]!;
      const local = bank.chunks.allocateLowest();
      if (local !== -1) {
        bank.idleSinceMs = -1;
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
    });
    this.bankRevision++;
    return true;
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
    if (this._pendingOldDirectoryBackings.length === 0) {
      this._pendingOldDirectoryBackings.push(this._clusterDirectoryBacking);
    } else {
      manager.releaseBacking(this._clusterDirectoryBacking);
    }
    this._clusterDirectoryBacking = nextBacking;
    this._clusterDirectoryBuffer = nextBacking.resource.resource!;
    this._clusterFreelist.grow(newCap);
    this.directoryRevision++;
    this.directoryBackingRevision++;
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

function _growPow2Clamped(needed: number, maxBytes: number): number {
  let cap = 1;
  while (cap < needed && cap < maxBytes) {
    cap *= 2;
  }
  return Math.min(cap, maxBytes);
}
