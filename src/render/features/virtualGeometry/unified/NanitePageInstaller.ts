import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { NativeGeometryData } from '../../../../shared/nanite/NativeGeometry.js';
import {
  NANITE_CHUNK_WORDS,
  NANITE_CLUSTER_FLAG_F32_POS,
  NANITE_CLUSTER_RECORD_WORDS,
  computeClusterLayout,
  countClusterStripRefs,
  estimateMaxClusterStripRefs,
  triangleBandIndex,
} from './NaniteLimits.js';
import type { NaniteBatchInstallItem, PlannedClusterPlacement, ReservedPage } from './NanitePagePool.js';
import decodeCode from '../shaders/nativePageDecode.wgsl';
import pageBitsAtomicCode from './shaders/common/nanitePageBitsAtomic.wgsl';
import transcodeCode from './shaders/naniteTranscode.wgsl';
import resolveSameCode from './shaders/naniteResolveRefsSame.wgsl';
import resolveCrossCode from './shaders/naniteResolveRefsCross.wgsl';

const STAGING_RING_SLOTS = 3;
const INITIAL_STAGING_SLOT_BYTES = 1024 * 1024;
const MAX_STAGING_SLOT_BYTES = 4 * 1024 * 1024;

export interface PlannedClusterPackItem {
  readonly localCluster: number;
  readonly wordOffsetInChunk: number;
  readonly normalWordOffset: number;
  readonly stripWordOffset: number;
  readonly indexDataWords: number;
  readonly totalWords: number;
  readonly forceF32: boolean;
  readonly hasIndices: boolean;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

interface StagingRingSlot {
  backing: ManagedBufferBacking | undefined;
  size: number;
  inUse: boolean;
}

interface DirChunkSlice {
  readonly reserved: ReservedPage;
  readonly offset: number;
  readonly clusterCount: number;
}

interface BankParamEntry {
  readonly sourceOffset: number;
  readonly sourceBound: number;
  readonly rawParameters: Uint32Array;
  readonly placement: PlannedClusterPlacement;
}

interface BankParamSlice {
  readonly sourceBuffer: GPUBuffer;
  readonly bank: number;
  readonly offset: number;
  readonly size: number;
  readonly entries: BankParamEntry[];
}

interface SameBankSlice {
  readonly bank: number;
  readonly offset: number;
  readonly size: number;
  readonly count: number;
  readonly words: number[];
}

interface CrossBankSlice {
  readonly srcBank: number;
  readonly dstBank: number;
  readonly offset: number;
  readonly size: number;
  readonly count: number;
  readonly words: number[];
}

export interface NanitePageInstallBankView {
  readonly buffer: GPUBuffer;
}

export interface NanitePageInstallEncodeResult {
  releaseResources(): void;
}

function _growPow2Clamped(needed: number, maxBytes: number): number {
  let cap = 1;
  while (cap < needed && cap < maxBytes) {
    cap *= 2;
  }
  return Math.min(cap, maxBytes);
}

/**
 * Greedily pack a page's clusters into 16 KiB sub-page chunks.
 */
export function planPageClusterPacks(
  data: NativeGeometryData,
  forceF32: boolean
): PlannedClusterPackItem[][] {
  const clusterCount = data.clusterCount;
  const rawParams = data.parameters;
  const chunkPacks: PlannedClusterPackItem[][] = [];
  let currentPack: PlannedClusterPackItem[] = [];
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
      forceF32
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
  return chunkPacks;
}

/**
 * Owns GPU transcoding & reference-resolution compute pipelines, the persistent staging ring,
 * and batch staging/dispatch encoding for NanitePagePool.
 */
export class NanitePageInstaller {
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
    private readonly _backend: WebGPUBackend,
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
  }

  static async create(backend: WebGPUBackend): Promise<NanitePageInstaller> {
    const manager = backend.buffers!;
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
      const storageEntries = (types: readonly GPUBufferBindingType[]): GPUBindGroupLayoutEntry[] =>
        types.map((type, binding) => ({
          binding,
          visibility: 4,
          buffer: { type },
        }));

      const [empty, transcodeLayout, sameLayout, crossLayout] = await Promise.all([
        backend.bindGroupLayouts.getOrCreate({ entries: [] }),
        backend.bindGroupLayouts.getOrCreate({
          entries: storageEntries(['read-only-storage', 'read-only-storage', 'storage']),
        }),
        backend.bindGroupLayouts.getOrCreate({
          entries: storageEntries(['read-only-storage', 'storage', 'storage']),
        }),
        backend.bindGroupLayouts.getOrCreate({
          entries: storageEntries(['read-only-storage', 'read-only-storage', 'storage', 'storage']),
        }),
      ]);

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

      const modSettled = await Promise.allSettled([
        acquireModule(
          'naniteUnified.transcode',
          ['transcodeIndependent'],
          `${pageBitsAtomicCode}\n${transcodeCode}\n${decodeCode}`
        ),
        acquireModule(
          'naniteUnified.resolveSame',
          ['resolveSameBank'],
          `${pageBitsAtomicCode}\n${resolveSameCode}`
        ),
        acquireModule(
          'naniteUnified.resolveCross',
          ['resolveCrossBank'],
          `${pageBitsAtomicCode}\n${resolveCrossCode}`
        ),
      ]);
      const modErr = modSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (modErr !== undefined) {
        throw modErr.reason;
      }
      const [transcodeModule, sameModule, crossModule] = modSettled.map(
        (s) => (s as PromiseFulfilledResult<ShaderModuleHandle>).value
      ) as [ShaderModuleHandle, ShaderModuleHandle, ShaderModuleHandle];

      const pipeSettled = await Promise.allSettled([
        acquireCompute(transcodeLayout, transcodeModule, 'transcodeIndependent'),
        acquireCompute(sameLayout, sameModule, 'resolveSameBank'),
        acquireCompute(crossLayout, crossModule, 'resolveCrossBank'),
      ]);
      const pipeErr = pipeSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (pipeErr !== undefined) {
        throw pipeErr.reason;
      }
      const [transcodePipeline, samePipeline, crossPipeline] = pipeSettled.map(
        (s) => (s as PromiseFulfilledResult<PipelineHandle<GPUComputePipeline>>).value
      ) as [
        PipelineHandle<GPUComputePipeline>,
        PipelineHandle<GPUComputePipeline>,
        PipelineHandle<GPUComputePipeline>,
      ];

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

      return new NanitePageInstaller(
        backend,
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

  /**
   * Pack staging data, copy ClusterDirectory rows, and encode GPU transcode + reference resolution passes.
   */
  encodeBatch(
    encoder: GPUCommandEncoder,
    items: readonly NaniteBatchInstallItem[],
    clusterDirectoryBuffer: GPUBuffer,
    banks: readonly NanitePageInstallBankView[]
  ): NanitePageInstallEncodeResult {
    const temporaryBackings: ManagedBufferBacking[] = [];
    const manager = this._backend.buffers!;
    const align = this._backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

    const dirChunks: DirChunkSlice[] = [];
    const transcodeGroups = new Map<GPUBuffer, Map<number, BankParamEntry[]>>();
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

    const bankParamSlices: BankParamSlice[] = [];
    for (const [sourceBuffer, bankMap] of transcodeGroups) {
      for (const [bank, entries] of bankMap) {
        const offset = alignBytes(stagingBytes);
        const size = entries.length * 64 * 4;
        bankParamSlices.push({ sourceBuffer, bank, offset, size, entries });
        stagingBytes = offset + size;
      }
    }

    const sameSlices: SameBankSlice[] = [];
    for (const [bank, words] of sameBankTasks) {
      const offset = alignBytes(stagingBytes);
      const size = words.length * 4;
      sameSlices.push({ bank, offset, size, count: words.length / 4, words });
      stagingBytes = offset + size;
    }

    const crossSlices: CrossBankSlice[] = [];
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
      this._backend.device.queue.writeBuffer(stagingBuffer, 0, this._stagingScratch, 0, alignedStagingBytes);
    } else {
      const stagingBackingResult = manager.tryCreateBacking({
        label: 'nanite unified transcode staging',
        size: alignedStagingBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true,
      });
      if ('reason' in stagingBackingResult) {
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
          clusterDirectoryBuffer,
          chunk.reserved.clusterSlots[runStart]! * rowBytes,
          (runEnd - runStart) * rowBytes
        );
        runStart = runEnd;
      }
    }

    const device = this._backend.device;
    const maxWg = device.limits.maxComputeWorkgroupsPerDimension;
    if (bankParamSlices.length > 0) {
      const transcodePass = encoder.beginComputePass({ label: 'nanite.pageTranscode' });
      transcodePass.setPipeline(this._transcodePipeline.pipeline!);
      for (const slice of bankParamSlices) {
        const bankRecord = banks[slice.bank]!;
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
          const bankRecord = banks[slice.bank]!;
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
          const srcRecord = banks[slice.srcBank]!;
          const dstRecord = banks[slice.dstBank]!;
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

    return {
      releaseResources: (): void => {
        if (ringSlot !== undefined) {
          ringSlot.inUse = false;
        }
        for (const backing of temporaryBackings) {
          manager.releaseBacking(backing);
        }
      },
    };
  }

  /** Diagnostic/test-only readback of the p21 fixed-point overflow counter, resetting it to zero. */
  async readOverflowCount(resetAfterRead = true): Promise<number> {
    const encoder = this._backend.device.createCommandEncoder({ label: 'nanite overflow readback' });
    const readBuf = this._overflowReadBacking.resource.resource!;
    encoder.copyBufferToBuffer(this._overflowBuffer, 0, readBuf, 0, 4);
    if (resetAfterRead) {
      encoder.clearBuffer(this._overflowBuffer, 0, 4);
    }
    this._backend.device.queue.submit([encoder.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ, 0, 4);
    try {
      return new Uint32Array(readBuf.getMappedRange(0, 4))[0]!;
    } finally {
      readBuf.unmap();
    }
  }

  destroy(): void {
    const manager = this._backend.buffers!;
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
    this._backend.pipelineCompiler.release(this._transcodePipeline);
    this._backend.pipelineCompiler.release(this._samePipeline);
    this._backend.pipelineCompiler.release(this._crossPipeline);
    for (const mod of this._modules) {
      this._backend.shaderCompiler.release(mod);
    }
  }

  private _populateStagingBytes(
    target: ArrayBuffer,
    dirChunks: readonly DirChunkSlice[],
    bankParamSlices: readonly BankParamSlice[],
    sameSlices: readonly SameBankSlice[],
    crossSlices: readonly CrossBankSlice[]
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
}
