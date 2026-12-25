import type { NativeLodDirectory } from '../../../../shared/nanite/NativeLodDirectory.js';
import {
  MZDR_NODE_FLAG_INTERNAL,
  MZDR_NODE_FLAG_LEAF,
  type MznMeshDirectoryView,
} from '../../../../shared/nanite/MznFormat.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import featureTransformMathCode from '../../../gpu/shaderLibrary/featureTransformMath.wgsl';
import type { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import { NANITE_NODE_CHILD_WORDS } from './NaniteLimits.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import nodeBoundsRefitCode from './shaders/naniteNodeBoundsRefit.wgsl';

const STAGE_COMPUTE = 4;
const UNIFORM_STRIDE = 256;
const INITIAL_REFIT_SLICE_CAPACITY = 128;

export interface NaniteRefitResourceRegistration {
  readonly resourceSlot: number;
  readonly dynSlotBase: number;
  readonly nodeBaseWord: number;
  readonly leafMetaWords: Uint32Array;
  readonly firstEdge: number;
  readonly directory?: NativeLodDirectory | undefined;
  readonly mznDirectory?: MznMeshDirectoryView | undefined;
  readonly rootsWordRel?: number | undefined;
  readonly rootCount?: number | undefined;
}

export interface StoredRefitResource {
  readonly resourceSlot: number;
  readonly dynSlotBase: number;
  readonly leafJobs: Uint32Array;
  readonly internalByHeight: readonly Uint32Array[];
  readonly rootJob?: readonly [number, number, number, number] | undefined;
}

export interface TileRefitHostState {
  readonly key: string;
  readonly localCount: number;
  readonly transformTableWordOffset: number;
  readonly boundsBacking: ManagedBufferBacking;
  refitEdgeWidthBytes: 2 | 4;
  refitEdgesBacking?: ManagedBufferBacking | undefined;
  readonly refitResources: Map<number, StoredRefitResource>;
  refitLeafJobsBacking?: ManagedBufferBacking | undefined;
  refitLeafJobsCapWords: number;
  refitLeafJobCount: number;
  refitInternalJobsBacking?: ManagedBufferBacking | undefined;
  refitInternalJobsCapWords: number;
  refitInternalHeightSpans: { readonly start: number; readonly count: number }[];
  refitRootJobsBacking?: ManagedBufferBacking | undefined;
  refitRootJobsCapWords: number;
  refitRootJobCount: number;
  refitTopologyDirty: boolean;
  needsRefit: boolean;
  refitLeafBindGroup?: GPUBindGroup | undefined;
  cachedRefitLeafUniformBuf?: GPUBuffer | undefined;
  cachedRefitLeafStaticBuf?: GPUBuffer | undefined;
  cachedRefitLeafPoolBuf?: GPUBuffer | undefined;
  cachedRefitLeafJobsBuf?: GPUBuffer | undefined;
  cachedRefitLeafEdgesBuf?: GPUBuffer | undefined;
  cachedRefitLeafDynBuf?: GPUBuffer | undefined;
  refitInternalBindGroup?: GPUBindGroup | undefined;
  cachedRefitIntUniformBuf?: GPUBuffer | undefined;
  cachedRefitIntStaticBuf?: GPUBuffer | undefined;
  cachedRefitIntPoolBuf?: GPUBuffer | undefined;
  cachedRefitIntJobsBuf?: GPUBuffer | undefined;
  cachedRefitIntEdgesBuf?: GPUBuffer | undefined;
  cachedRefitIntDynBuf?: GPUBuffer | undefined;
  refitRootBindGroup?: GPUBindGroup | undefined;
  cachedRefitRootUniformBuf?: GPUBuffer | undefined;
  cachedRefitRootStaticBuf?: GPUBuffer | undefined;
  cachedRefitRootPoolBuf?: GPUBuffer | undefined;
  cachedRefitRootJobsBuf?: GPUBuffer | undefined;
  cachedRefitRootEdgesBuf?: GPUBuffer | undefined;
  cachedRefitRootDynBuf?: GPUBuffer | undefined;
}

export function buildRefitResourceTopology(reg: NaniteRefitResourceRegistration): StoredRefitResource {
  const mznDir = reg.mznDirectory;
  const hWords =
    mznDir !== undefined
      ? undefined
      : reg.directory!.hierarchy instanceof Uint32Array
        ? reg.directory!.hierarchy
        : new Uint32Array(reg.directory!.hierarchy);
  const nodeCount = mznDir !== undefined ? mznDir.nodeCount : Math.floor(hWords!.length / 60);
  const childCount = nodeCount * 4;
  const coveredLeaves = new Uint8Array(childCount);

  const metaCount = reg.leafMetaWords.length;
  const extraFallbackSlots: number[] = [];
  for (let i = 0; i < metaCount; i++) {
    const slot = reg.leafMetaWords[i]! & 0xfffff;
    if (slot < childCount) {
      coveredLeaves[slot] = 1;
    }
  }
  if (mznDir !== undefined) {
    const mw = mznDir.nodeWords;
    for (let slot = 0; slot < childCount; slot++) {
      const flags = mw[slot * 16 + 12]!;
      if ((flags & MZDR_NODE_FLAG_LEAF) !== 0 && coveredLeaves[slot] === 0) {
        extraFallbackSlots.push(slot);
      }
    }
  } else {
    for (let n = 0; n < nodeCount; n++) {
      const base = n * 60;
      for (let ch = 0; ch < 4; ch++) {
        const rangeVal = hWords![base + 48 + ch * 3]!;
        if (rangeVal === 0xffffffff) {
          continue;
        }
        const countVal = (hWords![base + 48 + ch * 3 + 1]! >>> 16) & 0x1ff;
        if (rangeVal !== 0 || countVal !== 0) {
          const slot = n * 4 + ch;
          if (coveredLeaves[slot] === 0) {
            extraFallbackSlots.push(slot);
          }
        }
      }
    }
  }

  const leafJobs = new Uint32Array((metaCount + extraFallbackSlots.length) * 4);
  let edgeCursor = reg.firstEdge;
  for (let i = 0; i < metaCount; i++) {
    const packed = reg.leafMetaWords[i]!;
    const slot = packed & 0xfffff;
    const edgeCount = (packed >>> 20) & 0xfff;
    const base = i * 4;
    leafJobs[base] = (reg.dynSlotBase + slot) >>> 0;
    leafJobs[base + 1] = (reg.nodeBaseWord + slot * NANITE_NODE_CHILD_WORDS) >>> 0;
    leafJobs[base + 2] = edgeCursor >>> 0;
    leafJobs[base + 3] = edgeCount >>> 0;
    edgeCursor += edgeCount;
  }
  for (let i = 0; i < extraFallbackSlots.length; i++) {
    const slot = extraFallbackSlots[i]!;
    const base = (metaCount + i) * 4;
    leafJobs[base] = (reg.dynSlotBase + slot) >>> 0;
    leafJobs[base + 1] = (reg.nodeBaseWord + slot * NANITE_NODE_CHILD_WORDS) >>> 0;
    leafJobs[base + 2] = 0;
    leafJobs[base + 3] = 0;
  }

  // Compute strict bottom-up topological height per internal node so parents always run after children.
  const nodeHeight = new Int16Array(nodeCount).fill(-1);
  const slotHeight = (nodeId: number): number => {
    if (nodeId >= nodeCount) {
      return 0;
    }
    if (nodeHeight[nodeId]! >= 0) {
      return nodeHeight[nodeId]!;
    }
    nodeHeight[nodeId] = 0; // cycle guard
    let maxH = 0;
    if (mznDir !== undefined) {
      const mw = mznDir.nodeWords;
      for (let ch = 0; ch < 4; ch++) {
        const src = (nodeId * 4 + ch) * 16;
        if ((mw[src + 12]! & MZDR_NODE_FLAG_INTERNAL) !== 0) {
          const childNode = mw[src + 13]!;
          const chH = 1 + slotHeight(childNode);
          if (chH > maxH) {
            maxH = chH;
          }
        }
      }
    } else {
      const base = nodeId * 60;
      for (let ch = 0; ch < 4; ch++) {
        if (hWords![base + 48 + ch * 3] === 0xffffffff) {
          const childNode = hWords![base + 35 + ch * 4]!;
          const chH = 1 + slotHeight(childNode);
          if (chH > maxH) {
            maxH = chH;
          }
        }
      }
    }
    nodeHeight[nodeId] = maxH;
    return maxH;
  };
  const buckets: number[][] = [];
  if (mznDir !== undefined) {
    const mw = mznDir.nodeWords;
    for (let n = 0; n < nodeCount; n++) {
      for (let ch = 0; ch < 4; ch++) {
        const src = (n * 4 + ch) * 16;
        if ((mw[src + 12]! & MZDR_NODE_FLAG_INTERNAL) !== 0) {
          const childNode = mw[src + 13]!;
          if (childNode < nodeCount) {
            let validMask = 0;
            for (let gch = 0; gch < 4; gch++) {
              const gFlags = mw[(childNode * 4 + gch) * 16 + 12]!;
              if ((gFlags & (MZDR_NODE_FLAG_INTERNAL | MZDR_NODE_FLAG_LEAF)) !== 0) {
                validMask |= 1 << gch;
              }
            }
            const h = slotHeight(childNode);
            while (buckets.length <= h) {
              buckets.push([]);
            }
            const packedChildBase =
              (((reg.dynSlotBase + childNode * 4) & 0x0fffffff) | ((validMask & 0xf) << 28)) >>> 0;
            buckets[h]!.push((reg.dynSlotBase + n * 4 + ch) >>> 0, packedChildBase);
          }
        }
      }
    }
  } else {
    for (let n = 0; n < nodeCount; n++) {
      const base = n * 60;
      for (let ch = 0; ch < 4; ch++) {
        if (hWords![base + 48 + ch * 3] === 0xffffffff) {
          const childNode = hWords![base + 35 + ch * 4]!;
          if (childNode < nodeCount) {
            const cBase = childNode * 60;
            let validMask = 0;
            for (let gch = 0; gch < 4; gch++) {
              const cRange = hWords![cBase + 48 + gch * 3]!;
              const cCount = (hWords![cBase + 48 + gch * 3 + 1]! >>> 16) & 0x1ff;
              if (cRange === 0xffffffff || cRange !== 0 || cCount !== 0) {
                validMask |= 1 << gch;
              }
            }
            const h = slotHeight(childNode);
            while (buckets.length <= h) {
              buckets.push([]);
            }
            const packedChildBase =
              (((reg.dynSlotBase + childNode * 4) & 0x0fffffff) | ((validMask & 0xf) << 28)) >>> 0;
            buckets[h]!.push((reg.dynSlotBase + n * 4 + ch) >>> 0, packedChildBase);
          }
        }
      }
    }
  }
  const internalByHeight = buckets.map((b) => Uint32Array.from(b));
  const rootCount = reg.rootCount ?? 0;
  const rootJob: readonly [number, number, number, number] | undefined =
    rootCount > 0 && reg.rootsWordRel !== undefined
      ? [
          (reg.dynSlotBase + nodeCount * 4) >>> 0,
          reg.dynSlotBase >>> 0,
          reg.rootsWordRel >>> 0,
          rootCount >>> 0,
        ]
      : undefined;
  return {
    resourceSlot: reg.resourceSlot,
    dynSlotBase: reg.dynSlotBase,
    leafJobs,
    internalByHeight,
    rootJob,
  };
}

/**
 * Pure-GPU bottom-up dynamic BVH node AABB refit pass for exploded/transformed MZFT v3 Nanite tiles.
 * Owned by NaniteFeatureTransformPass; executes only on frames where feature matrices or fine mounts change.
 */
export class NaniteNodeBoundsRefitPass {
  private _refitLayout!: BindGroupLayoutRecord;
  private _refitModule: ShaderModuleHandle | undefined;
  private _refitLeafPipeline!: PipelineHandle<GPUComputePipeline>;
  private _refitInternalPipeline!: PipelineHandle<GPUComputePipeline>;
  private _refitRootPipeline!: PipelineHandle<GPUComputePipeline>;
  private _refitUniformBacking!: ManagedBufferBacking;
  private _refitUniformCapacity = INITIAL_REFIT_SLICE_CAPACITY;
  private _refitUniformWords = new Uint32Array((INITIAL_REFIT_SLICE_CAPACITY * UNIFORM_STRIDE) / 4);
  private _lastDynBoundsRev = -1;
  private _pendingDispatchCount = 0;
  private readonly _pendingCommits: TileRefitHostState[] = [];
  private _scratchLeafSliceIdx = new Uint32Array(16);
  private _scratchRootSliceIdx = new Uint32Array(16);
  private readonly _scratchInternalDispatches: {
    tile: TileRefitHostState;
    slice: number;
    count: number;
  }[] = [];

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _alloc: (
      label: string,
      size: number,
      usage: GPUBufferUsageFlags
    ) => ManagedBufferBacking,
    private readonly _queueRelease: (backing: ManagedBufferBacking) => void
  ) {}

  async prepare(emptyLayout: BindGroupLayoutRecord): Promise<void> {
    const b = this._backend;
    this._refitLayout = await b.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: STAGE_COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 32 },
        },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const refitPl = await b.pipelineLayouts.getOrCreate([
      this._refitLayout,
      emptyLayout,
      emptyLayout,
      emptyLayout,
    ]);
    this._refitModule = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'naniteFeatureTransform.nodeBoundsRefit',
        stage: 'compute',
        entryPoints: ['refitLeafNodeBounds', 'refitInternalNodeBounds', 'refitResourceRootBounds'],
        code: `${featureTransformMathCode}\n${nodeBoundsRefitCode}`,
      }),
    });
    this._refitLeafPipeline = await b.pipelineCompiler.acquireCompute({
      layout: refitPl,
      compute: { module: this._refitModule, entryPoint: 'refitLeafNodeBounds' },
    });
    this._refitInternalPipeline = await b.pipelineCompiler.acquireCompute({
      layout: refitPl,
      compute: { module: this._refitModule, entryPoint: 'refitInternalNodeBounds' },
    });
    this._refitRootPipeline = await b.pipelineCompiler.acquireCompute({
      layout: refitPl,
      compute: { module: this._refitModule, entryPoint: 'refitResourceRootBounds' },
    });
    this._refitUniformBacking = this._alloc(
      'nanite feature refit uniforms',
      this._refitUniformCapacity * UNIFORM_STRIDE,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
  }

  get pendingDispatchCount(): number {
    return this._pendingDispatchCount;
  }

  setTileRefitEdges(tile: TileRefitHostState, edgeWords: Uint32Array, edgeWidthBytes: 2 | 4): void {
    if (edgeWords.length === 0) {
      return;
    }
    if (tile.refitEdgesBacking !== undefined) {
      this._queueRelease(tile.refitEdgesBacking);
    }
    const backing = this._alloc(
      `nanite refit edges m${tile.key}`,
      edgeWords.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this._backend.device.queue.writeBuffer(
      backing.resource.resource!,
      0,
      edgeWords.buffer,
      edgeWords.byteOffset,
      edgeWords.byteLength
    );
    tile.refitEdgesBacking = backing;
    tile.refitEdgeWidthBytes = edgeWidthBytes;
    if (tile.refitResources.size > 0) {
      tile.needsRefit = true;
    }
  }

  registerTileRefitResource(tile: TileRefitHostState, reg: NaniteRefitResourceRegistration): void {
    tile.refitResources.set(reg.resourceSlot, buildRefitResourceTopology(reg));
    tile.refitTopologyDirty = true;
    tile.needsRefit = true;
  }

  unregisterTileRefitResource(tile: TileRefitHostState, resourceSlot: number): void {
    if (tile.refitResources.delete(resourceSlot)) {
      tile.refitTopologyDirty = true;
    }
  }

  queueTileRefitBuffersRelease(tile: TileRefitHostState): void {
    if (tile.refitEdgesBacking !== undefined) {
      this._queueRelease(tile.refitEdgesBacking);
      tile.refitEdgesBacking = undefined;
    }
    if (tile.refitLeafJobsBacking !== undefined) {
      this._queueRelease(tile.refitLeafJobsBacking);
      tile.refitLeafJobsBacking = undefined;
    }
    if (tile.refitInternalJobsBacking !== undefined) {
      this._queueRelease(tile.refitInternalJobsBacking);
      tile.refitInternalJobsBacking = undefined;
    }
    if (tile.refitRootJobsBacking !== undefined) {
      this._queueRelease(tile.refitRootJobsBacking);
      tile.refitRootJobsBacking = undefined;
    }
    tile.refitResources.clear();
  }

  resetFramePending(): void {
    this._pendingDispatchCount = 0;
    this._pendingCommits.length = 0;
  }

  encode<T extends TileRefitHostState>(
    encoder: GPUCommandEncoder,
    pool: NaniteFeatureStylePool,
    scene: NaniteSceneTable | undefined,
    tiles: ReadonlyMap<string, T>,
    computeTiles: readonly { readonly tile: T; readonly kind: 'change' | 'stream' | 'settle' }[],
    statefulJobs: readonly { readonly tile: T; readonly op: 'init' | 'step' | 'repair' }[]
  ): void {
    if (scene === undefined) {
      return;
    }
    if (scene.dynNodeBoundsRevision !== this._lastDynBoundsRev) {
      this._lastDynBoundsRev = scene.dynNodeBoundsRevision;
      for (const tile of tiles.values()) {
        if (tile.refitResources.size > 0) {
          tile.needsRefit = true;
        }
      }
    }
    for (let i = 0; i < computeTiles.length; i++) {
      const ct = computeTiles[i]!;
      if ((ct.kind === 'change' || ct.kind === 'stream') && ct.tile.refitResources.size > 0) {
        ct.tile.needsRefit = true;
      }
    }
    for (let i = 0; i < statefulJobs.length; i++) {
      const sj = statefulJobs[i]!;
      if ((sj.op === 'init' || sj.op === 'step') && sj.tile.refitResources.size > 0) {
        sj.tile.needsRefit = true;
      }
    }

    const refitTiles = this._pendingCommits;
    for (const tile of tiles.values()) {
      if (tile.needsRefit && tile.refitResources.size > 0 && tile.refitEdgesBacking !== undefined) {
        if (tile.refitTopologyDirty) {
          this._rebuildTileRefitBuffers(tile);
          tile.refitTopologyDirty = false;
        }
        if (tile.refitLeafJobCount > 0 && tile.refitLeafJobsBacking !== undefined) {
          refitTiles.push(tile);
        }
      }
    }
    if (refitTiles.length === 0) {
      return;
    }
    this._pendingDispatchCount = refitTiles.length;

    let maxHeightPasses = 0;
    let totalSlices = 0;
    let anyRootJobs = false;
    for (let i = 0; i < refitTiles.length; i++) {
      const t = refitTiles[i]!;
      totalSlices += 1;
      if (t.refitInternalHeightSpans.length > maxHeightPasses) {
        maxHeightPasses = t.refitInternalHeightSpans.length;
      }
      for (let h = 0; h < t.refitInternalHeightSpans.length; h++) {
        if (t.refitInternalHeightSpans[h]!.count > 0) {
          totalSlices++;
        }
      }
      if (t.refitRootJobCount > 0 && t.refitRootJobsBacking !== undefined) {
        totalSlices++;
        anyRootJobs = true;
      }
    }
    if (totalSlices > this._refitUniformCapacity) {
      let nextCap = this._refitUniformCapacity;
      while (nextCap < totalSlices) {
        nextCap *= 2;
      }
      const nextU = this._alloc(
        'nanite feature refit uniforms',
        nextCap * UNIFORM_STRIDE,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this._queueRelease(this._refitUniformBacking);
      this._refitUniformBacking = nextU;
      this._refitUniformCapacity = nextCap;
      this._refitUniformWords = new Uint32Array((nextCap * UNIFORM_STRIDE) / 4);
    }

    const device = this._backend.device;
    const strideWords = UNIFORM_STRIDE / 4;
    const hierarchyBase = scene.hierarchyBaseWord >>> 0;
    let sliceIdx = 0;
    if (this._scratchLeafSliceIdx.length < refitTiles.length) {
      let nextLen = this._scratchLeafSliceIdx.length;
      while (nextLen < refitTiles.length) {
        nextLen *= 2;
      }
      this._scratchLeafSliceIdx = new Uint32Array(nextLen);
      this._scratchRootSliceIdx = new Uint32Array(nextLen);
    }
    const leafSliceIdx = this._scratchLeafSliceIdx;
    const rootSliceIdx = this._scratchRootSliceIdx;
    const internalDispatches = this._scratchInternalDispatches;
    internalDispatches.length = 0;

    for (let i = 0; i < refitTiles.length; i++) {
      const tile = refitTiles[i]!;
      const w = sliceIdx * strideWords;
      this._refitUniformWords[w] = tile.refitLeafJobCount >>> 0;
      this._refitUniformWords[w + 1] = 0;
      this._refitUniformWords[w + 2] = tile.transformTableWordOffset >>> 0;
      this._refitUniformWords[w + 3] = tile.refitEdgeWidthBytes === 2 ? 1 : 0;
      this._refitUniformWords[w + 4] = hierarchyBase;
      this._refitUniformWords[w + 5] = tile.localCount >>> 0;
      this._refitUniformWords[w + 6] = 0;
      this._refitUniformWords[w + 7] = 0;
      leafSliceIdx[i] = sliceIdx++;
    }
    for (let h = 0; h < maxHeightPasses; h++) {
      for (let i = 0; i < refitTiles.length; i++) {
        const tile = refitTiles[i]!;
        const span = tile.refitInternalHeightSpans[h];
        if (span === undefined || span.count === 0) {
          continue;
        }
        const w = sliceIdx * strideWords;
        this._refitUniformWords[w] = span.count >>> 0;
        this._refitUniformWords[w + 1] = span.start >>> 0;
        this._refitUniformWords[w + 2] = tile.transformTableWordOffset >>> 0;
        this._refitUniformWords[w + 3] = 0;
        this._refitUniformWords[w + 4] = hierarchyBase;
        this._refitUniformWords[w + 5] = tile.localCount >>> 0;
        this._refitUniformWords[w + 6] = 0;
        this._refitUniformWords[w + 7] = 0;
        internalDispatches.push({ tile, slice: sliceIdx++, count: span.count });
      }
    }
    if (anyRootJobs) {
      for (let i = 0; i < refitTiles.length; i++) {
        const tile = refitTiles[i]!;
        if (tile.refitRootJobCount > 0 && tile.refitRootJobsBacking !== undefined) {
          const w = sliceIdx * strideWords;
          this._refitUniformWords[w] = tile.refitRootJobCount >>> 0;
          this._refitUniformWords[w + 1] = 0;
          this._refitUniformWords[w + 2] = tile.transformTableWordOffset >>> 0;
          this._refitUniformWords[w + 3] = 0;
          this._refitUniformWords[w + 4] = hierarchyBase;
          this._refitUniformWords[w + 5] = tile.localCount >>> 0;
          this._refitUniformWords[w + 6] = 0;
          this._refitUniformWords[w + 7] = 0;
          rootSliceIdx[i] = sliceIdx++;
        } else {
          rootSliceIdx[i] = 0xffffffff;
        }
      }
    }

    const refitUniformBuf = this._refitUniformBacking.resource.resource!;
    device.queue.writeBuffer(refitUniformBuf, 0, this._refitUniformWords, 0, sliceIdx * strideWords);

    const staticBuf = scene.staticSceneBuffer;
    const poolBuf = pool.buffer;
    const dynBuf = scene.dynNodeBoundsBuffer;

    const pass = encoder.beginComputePass({ label: 'nanite.nodeBoundsRefit' });
    pass.setPipeline(this._refitLeafPipeline.pipeline!);
    for (let i = 0; i < refitTiles.length; i++) {
      const tile = refitTiles[i]!;
      const leafJobsBuf = tile.refitLeafJobsBacking!.resource.resource!;
      const edgesBuf = tile.refitEdgesBacking!.resource.resource!;
      if (
        tile.refitLeafBindGroup === undefined ||
        tile.cachedRefitLeafUniformBuf !== refitUniformBuf ||
        tile.cachedRefitLeafStaticBuf !== staticBuf ||
        tile.cachedRefitLeafPoolBuf !== poolBuf ||
        tile.cachedRefitLeafJobsBuf !== leafJobsBuf ||
        tile.cachedRefitLeafEdgesBuf !== edgesBuf ||
        tile.cachedRefitLeafDynBuf !== dynBuf
      ) {
        tile.refitLeafBindGroup = device.createBindGroup({
          layout: this._refitLayout.layout,
          entries: [
            { binding: 0, resource: { buffer: refitUniformBuf, offset: 0, size: 32 } },
            { binding: 1, resource: { buffer: staticBuf } },
            { binding: 2, resource: { buffer: tile.boundsBacking.resource.resource! } },
            { binding: 3, resource: { buffer: poolBuf } },
            { binding: 4, resource: { buffer: leafJobsBuf } },
            { binding: 5, resource: { buffer: edgesBuf } },
            { binding: 6, resource: { buffer: dynBuf } },
          ],
        });
        tile.cachedRefitLeafUniformBuf = refitUniformBuf;
        tile.cachedRefitLeafStaticBuf = staticBuf;
        tile.cachedRefitLeafPoolBuf = poolBuf;
        tile.cachedRefitLeafJobsBuf = leafJobsBuf;
        tile.cachedRefitLeafEdgesBuf = edgesBuf;
        tile.cachedRefitLeafDynBuf = dynBuf;
      }
      pass.setBindGroup(0, tile.refitLeafBindGroup, [leafSliceIdx[i]! * UNIFORM_STRIDE]);
      pass.dispatchWorkgroups(Math.ceil(tile.refitLeafJobCount / 64), 1, 1);
    }

    if (internalDispatches.length > 0) {
      pass.setPipeline(this._refitInternalPipeline.pipeline!);
      for (let i = 0; i < internalDispatches.length; i++) {
        const d = internalDispatches[i]!;
        const tile = d.tile;
        const intJobsBuf = tile.refitInternalJobsBacking!.resource.resource!;
        const edgesBuf = tile.refitEdgesBacking!.resource.resource!;
        if (
          tile.refitInternalBindGroup === undefined ||
          tile.cachedRefitIntUniformBuf !== refitUniformBuf ||
          tile.cachedRefitIntStaticBuf !== staticBuf ||
          tile.cachedRefitIntPoolBuf !== poolBuf ||
          tile.cachedRefitIntJobsBuf !== intJobsBuf ||
          tile.cachedRefitIntEdgesBuf !== edgesBuf ||
          tile.cachedRefitIntDynBuf !== dynBuf
        ) {
          tile.refitInternalBindGroup = device.createBindGroup({
            layout: this._refitLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: refitUniformBuf, offset: 0, size: 32 } },
              { binding: 1, resource: { buffer: staticBuf } },
              { binding: 2, resource: { buffer: tile.boundsBacking.resource.resource! } },
              { binding: 3, resource: { buffer: poolBuf } },
              { binding: 4, resource: { buffer: intJobsBuf } },
              { binding: 5, resource: { buffer: edgesBuf } },
              { binding: 6, resource: { buffer: dynBuf } },
            ],
          });
          tile.cachedRefitIntUniformBuf = refitUniformBuf;
          tile.cachedRefitIntStaticBuf = staticBuf;
          tile.cachedRefitIntPoolBuf = poolBuf;
          tile.cachedRefitIntJobsBuf = intJobsBuf;
          tile.cachedRefitIntEdgesBuf = edgesBuf;
          tile.cachedRefitIntDynBuf = dynBuf;
        }
        pass.setBindGroup(0, tile.refitInternalBindGroup, [d.slice * UNIFORM_STRIDE]);
        pass.dispatchWorkgroups(Math.ceil(d.count / 64), 1, 1);
      }
      internalDispatches.length = 0;
    }

    if (anyRootJobs) {
      pass.setPipeline(this._refitRootPipeline.pipeline!);
      for (let i = 0; i < refitTiles.length; i++) {
        const slice = rootSliceIdx[i]!;
        if (slice === 0xffffffff) {
          continue;
        }
        const tile = refitTiles[i]!;
        const rootJobsBuf = tile.refitRootJobsBacking!.resource.resource!;
        const edgesBuf = tile.refitEdgesBacking!.resource.resource!;
        if (
          tile.refitRootBindGroup === undefined ||
          tile.cachedRefitRootUniformBuf !== refitUniformBuf ||
          tile.cachedRefitRootStaticBuf !== staticBuf ||
          tile.cachedRefitRootPoolBuf !== poolBuf ||
          tile.cachedRefitRootJobsBuf !== rootJobsBuf ||
          tile.cachedRefitRootEdgesBuf !== edgesBuf ||
          tile.cachedRefitRootDynBuf !== dynBuf
        ) {
          tile.refitRootBindGroup = device.createBindGroup({
            layout: this._refitLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: refitUniformBuf, offset: 0, size: 32 } },
              { binding: 1, resource: { buffer: staticBuf } },
              { binding: 2, resource: { buffer: tile.boundsBacking.resource.resource! } },
              { binding: 3, resource: { buffer: poolBuf } },
              { binding: 4, resource: { buffer: rootJobsBuf } },
              { binding: 5, resource: { buffer: edgesBuf } },
              { binding: 6, resource: { buffer: dynBuf } },
            ],
          });
          tile.cachedRefitRootUniformBuf = refitUniformBuf;
          tile.cachedRefitRootStaticBuf = staticBuf;
          tile.cachedRefitRootPoolBuf = poolBuf;
          tile.cachedRefitRootJobsBuf = rootJobsBuf;
          tile.cachedRefitRootEdgesBuf = edgesBuf;
          tile.cachedRefitRootDynBuf = dynBuf;
        }
        pass.setBindGroup(0, tile.refitRootBindGroup, [slice * UNIFORM_STRIDE]);
        pass.dispatchWorkgroups(Math.ceil(tile.refitRootJobCount / 64), 1, 1);
      }
    }
    pass.end();
  }

  settle(submitted: boolean): void {
    if (submitted) {
      for (let i = 0; i < this._pendingCommits.length; i++) {
        this._pendingCommits[i]!.needsRefit = false;
      }
    }
    this._pendingDispatchCount = 0;
    this._pendingCommits.length = 0;
  }

  destroy(): void {
    if (this._refitUniformBacking !== undefined) {
      this._queueRelease(this._refitUniformBacking);
    }
    if (this._refitLeafPipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._refitLeafPipeline);
    }
    if (this._refitInternalPipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._refitInternalPipeline);
    }
    if (this._refitRootPipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._refitRootPipeline);
    }
    if (this._refitModule !== undefined) {
      this._backend.shaderCompiler.release(this._refitModule);
      this._refitModule = undefined;
    }
  }

  private _rebuildTileRefitBuffers(tile: TileRefitHostState): void {
    let totalLeafWords = 0;
    let maxHeights = 0;
    for (const res of tile.refitResources.values()) {
      totalLeafWords += res.leafJobs.length;
      if (res.internalByHeight.length > maxHeights) {
        maxHeights = res.internalByHeight.length;
      }
    }
    tile.refitLeafJobCount = totalLeafWords >>> 2;
    if (totalLeafWords > 0) {
      const mergedLeaf = new Uint32Array(totalLeafWords);
      let cursor = 0;
      for (const res of tile.refitResources.values()) {
        mergedLeaf.set(res.leafJobs, cursor);
        cursor += res.leafJobs.length;
      }
      if (tile.refitLeafJobsBacking === undefined || totalLeafWords > tile.refitLeafJobsCapWords) {
        let cap = Math.max(256, tile.refitLeafJobsCapWords);
        while (cap < totalLeafWords) {
          cap *= 2;
        }
        if (tile.refitLeafJobsBacking !== undefined) {
          this._queueRelease(tile.refitLeafJobsBacking);
        }
        tile.refitLeafJobsBacking = this._alloc(
          `nanite refit leafJobs m${tile.key}`,
          cap * 4,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
        tile.refitLeafJobsCapWords = cap;
      }
      this._backend.device.queue.writeBuffer(tile.refitLeafJobsBacking.resource.resource!, 0, mergedLeaf);
    }

    const heightWordCounts = new Uint32Array(maxHeights);
    let totalInternalWords = 0;
    for (const res of tile.refitResources.values()) {
      for (let h = 0; h < res.internalByHeight.length; h++) {
        const len = res.internalByHeight[h]!.length;
        heightWordCounts[h] = heightWordCounts[h]! + len;
        totalInternalWords += len;
      }
    }
    const spans: { readonly start: number; readonly count: number }[] = [];
    if (totalInternalWords > 0) {
      const mergedInt = new Uint32Array(totalInternalWords);
      let cursor = 0;
      for (let h = 0; h < maxHeights; h++) {
        const startJob = cursor >>> 1;
        for (const res of tile.refitResources.values()) {
          const arr = res.internalByHeight[h];
          if (arr !== undefined && arr.length > 0) {
            mergedInt.set(arr, cursor);
            cursor += arr.length;
          }
        }
        spans.push({ start: startJob, count: (cursor >>> 1) - startJob });
      }
      if (
        tile.refitInternalJobsBacking === undefined ||
        totalInternalWords > tile.refitInternalJobsCapWords
      ) {
        let cap = Math.max(128, tile.refitInternalJobsCapWords);
        while (cap < totalInternalWords) {
          cap *= 2;
        }
        if (tile.refitInternalJobsBacking !== undefined) {
          this._queueRelease(tile.refitInternalJobsBacking);
        }
        tile.refitInternalJobsBacking = this._alloc(
          `nanite refit intJobs m${tile.key}`,
          cap * 4,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
        tile.refitInternalJobsCapWords = cap;
      }
      this._backend.device.queue.writeBuffer(tile.refitInternalJobsBacking.resource.resource!, 0, mergedInt);
    }
    tile.refitInternalHeightSpans = spans;

    let rootJobCount = 0;
    for (const res of tile.refitResources.values()) {
      if (res.rootJob !== undefined) {
        rootJobCount++;
      }
    }
    tile.refitRootJobCount = rootJobCount;
    if (rootJobCount > 0) {
      const totalRootWords = rootJobCount * 4;
      const mergedRoot = new Uint32Array(totalRootWords);
      let rCursor = 0;
      for (const res of tile.refitResources.values()) {
        const rj = res.rootJob;
        if (rj !== undefined) {
          mergedRoot[rCursor++] = rj[0];
          mergedRoot[rCursor++] = rj[1];
          mergedRoot[rCursor++] = rj[2];
          mergedRoot[rCursor++] = rj[3];
        }
      }
      if (tile.refitRootJobsBacking === undefined || totalRootWords > tile.refitRootJobsCapWords) {
        let cap = Math.max(64, tile.refitRootJobsCapWords);
        while (cap < totalRootWords) {
          cap *= 2;
        }
        if (tile.refitRootJobsBacking !== undefined) {
          this._queueRelease(tile.refitRootJobsBacking);
        }
        tile.refitRootJobsBacking = this._alloc(
          `nanite refit rootJobs m${tile.key}`,
          cap * 4,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
        tile.refitRootJobsCapWords = cap;
      }
      this._backend.device.queue.writeBuffer(tile.refitRootJobsBacking.resource.resource!, 0, mergedRoot);
    }
  }
}
