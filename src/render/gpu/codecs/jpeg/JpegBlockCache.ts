import {
  JPEG_HUFFMAN_TABLE_STRIDE,
  JPEG_QUANT_TABLE_STRIDE,
  indexJpegTexture,
  writeJpegHuffmanTableWords,
  type IndexedJpegMip,
} from '../../../../shared/textures/jpeg/jpegIndexer.js';
import type { WebGPUBackend } from '../../WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../shaders/ShaderSource.js';
import pbrLightingCode from '../../shaderLibrary/pbrLighting.wgsl';
import jpegSampleCode from '../../shaderLibrary/jpegBlockSample.wgsl';
import pbrJpegFragmentCode from '../../../features/model/shaders/pbrModelJpegFragment.wgsl';
import compactCode from './shaders/jpegCompact.wgsl';
import decodeCode from './shaders/jpegBlockDecode.wgsl';
import type {
  JpegBlockIndexedBatchItem,
  JpegBlockMaterialHandle,
  JpegBlockMaterialProvider,
  MountedJpegBlockDrawRef,
} from '../../../features/model/GltfPbrModelRuntime.js';

const STAGE_FRAGMENT = 2;
const STAGE_COMPUTE = 4;
const ATLAS_PAGE_SIZE = 2048;
const ATLAS_INNER_SIZE = 16;
const ATLAS_GUARD_BAND = 1;
const ATLAS_SLOT_PITCH = ATLAS_INNER_SIZE + ATLAS_GUARD_BAND * 2; // 18
const ATLAS_SLOTS_PER_ROW = Math.floor(ATLAS_PAGE_SIZE / ATLAS_SLOT_PITCH); // 113
const ATLAS_SLOTS_PER_PAGE = ATLAS_SLOTS_PER_ROW * ATLAS_SLOTS_PER_ROW; // 12,769
const DEFAULT_ATLAS_PAGES = 2; // 32 MiB -> 25,538 live 16x16 MCU blocks
const MAX_DECODE_QUEUE_PER_FRAME = 1024;
const MIP_INFO_STRIDE = 20;
const TEX_META_STRIDE = 4;
const INVALID_SLOT = 0xffffffff;

interface RegisteredJpegTexture {
  readonly id: number;
  readonly cacheKey: string;
  readonly name: string;
  readonly mips: readonly IndexedJpegMip[];
  readonly packedHuffman: readonly Uint32Array[];
  readonly compressedArenaBytes: number;
  refCount: number;
}

function prepackMipHuffmanWords(mips: readonly IndexedJpegMip[]): readonly Uint32Array[] {
  return mips.map((mip) => {
    const words = new Uint32Array(6 * JPEG_HUFFMAN_TABLE_STRIDE);
    for (let ht = 0; ht < 6; ht++) {
      writeJpegHuffmanTableWords(words, ht * JPEG_HUFFMAN_TABLE_STRIDE, mip.huffmanTables[ht]!);
    }
    return words;
  });
}

function computeCompressedArenaBytes(mips: readonly IndexedJpegMip[]): number {
  let bytes = 0;
  for (const m of mips) {
    bytes +=
      m.onlyAcData.byteLength +
      m.mcuIndex.byteLength +
      (6 * JPEG_HUFFMAN_TABLE_STRIDE + 2 * JPEG_QUANT_TABLE_STRIDE) * 4;
  }
  return bytes;
}

/**
 * Shared GPU On-Demand JPEG MCU Block-Cache Decoder & Atlas (`jpeg_textures` port for MapZeta).
 * Keeps compressed AC/DC bitstreams + MCU bit indices in GPU storage buffers and decodes only
 * visible 16x16 MCU blocks via Loeffler 8x8 IDCT compute shaders into a fixed-budget RGBA8 atlas.
 */
export class JpegBlockCache implements JpegBlockMaterialProvider {
  readonly bindGroupLayout: BindGroupLayoutRecord;
  readonly fragmentCode: string;
  readonly entryNormal = 'fsPbrModelJpeg';
  readonly entryTemporal = 'fsPbrModelJpegTemporal';

  private readonly _textures: (RegisteredJpegTexture | undefined)[] = [];
  private readonly _keyToId = new Map<string, number>();
  private _srcArenaBuf: GPUBuffer;
  private _stateBuf: GPUBuffer;
  private _atomicBuf: GPUBuffer;
  private readonly _indirectBuf: GPUBuffer;
  private readonly _decodeUniformBuf: GPUBuffer;
  private readonly _compactUniformBuf: GPUBuffer;
  private readonly _sampleUniformBuf: GPUBuffer;

  private _decodeBindGroup: GPUBindGroup;
  private _compactBindGroup: GPUBindGroup;
  private _sampleBindGroup: GPUBindGroup;

  private _totalKeys = 1;
  private _totalMips = 0;
  private _flagWords = 1;
  private _gpuBytes = 0;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _pageCount: number,
    private readonly _totalSlots: number,
    sampleLayout: BindGroupLayoutRecord,
    private readonly _decodeLayout: BindGroupLayoutRecord,
    private readonly _compactLayout: BindGroupLayoutRecord,
    private readonly _decodeModule: ShaderModuleHandle,
    private readonly _compactModule: ShaderModuleHandle,
    private readonly _decodePipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _resetQueuePipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _compactPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _finalizePipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _atlasTex: GPUTexture,
    private readonly _atlasStorageView: GPUTextureView,
    private readonly _atlasSampleView: GPUTextureView,
    private readonly _atlasSampler: GPUSampler,
    srcArenaBuf: GPUBuffer,
    stateBuf: GPUBuffer,
    atomicBuf: GPUBuffer,
    indirectBuf: GPUBuffer,
    decodeUniformBuf: GPUBuffer,
    compactUniformBuf: GPUBuffer,
    sampleUniformBuf: GPUBuffer
  ) {
    this.bindGroupLayout = sampleLayout;
    this.fragmentCode = `${pbrLightingCode}\n${jpegSampleCode}\n${pbrJpegFragmentCode}`;
    this._srcArenaBuf = srcArenaBuf;
    this._stateBuf = stateBuf;
    this._atomicBuf = atomicBuf;
    this._indirectBuf = indirectBuf;
    this._decodeUniformBuf = decodeUniformBuf;
    this._compactUniformBuf = compactUniformBuf;
    this._sampleUniformBuf = sampleUniformBuf;
    this._decodeBindGroup = this._buildDecodeBindGroup();
    this._compactBindGroup = this._buildCompactBindGroup();
    this._sampleBindGroup = this._buildSampleBindGroup();
  }

  static async create(backend: WebGPUBackend, pageCount = DEFAULT_ATLAS_PAGES): Promise<JpegBlockCache> {
    const device = backend.device;
    const clampedPages = Math.max(1, Math.min(8, pageCount | 0));
    const totalSlots = clampedPages * ATLAS_SLOTS_PER_PAGE;

    const sampleLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: STAGE_FRAGMENT, buffer: { type: 'uniform', minBindingSize: 48 } },
        { binding: 1, visibility: STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
        {
          binding: 4,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        { binding: 5, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
      ],
    });

    const decodeLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        {
          binding: 3,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d-array' },
        },
        { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'uniform', minBindingSize: 64 } },
      ],
    });

    const compactLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'uniform', minBindingSize: 32 } },
      ],
    });

    const emptyLayout = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const decodePl = await backend.pipelineLayouts.getOrCreate([
      decodeLayout,
      emptyLayout,
      emptyLayout,
      emptyLayout,
    ]);
    const compactPl = await backend.pipelineLayouts.getOrCreate([
      compactLayout,
      emptyLayout,
      emptyLayout,
      emptyLayout,
    ]);

    const [decodeModule, compactModule] = await Promise.all([
      createShaderSource({
        id: 'gpuCodec.jpegBlockDecode',
        stage: 'compute',
        entryPoints: ['decodeJpegBlocks'],
        code: decodeCode,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      createShaderSource({
        id: 'gpuCodec.jpegCompact',
        stage: 'compute',
        entryPoints: ['resetQueue', 'compactRequests', 'finalizeIndirect'],
        code: compactCode,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
    ]);

    const [decodePipeline, resetQueuePipeline, compactPipeline, finalizePipeline] = await Promise.all([
      backend.pipelineCompiler.acquireCompute({
        layout: decodePl,
        compute: { module: decodeModule, entryPoint: 'decodeJpegBlocks' },
      }),
      backend.pipelineCompiler.acquireCompute({
        layout: compactPl,
        compute: { module: compactModule, entryPoint: 'resetQueue' },
      }),
      backend.pipelineCompiler.acquireCompute({
        layout: compactPl,
        compute: { module: compactModule, entryPoint: 'compactRequests' },
      }),
      backend.pipelineCompiler.acquireCompute({
        layout: compactPl,
        compute: { module: compactModule, entryPoint: 'finalizeIndirect' },
      }),
    ]);

    const atlasTex = device.createTexture({
      label: `jpeg block cache atlas (${ATLAS_PAGE_SIZE}x${clampedPages})`,
      size: { width: ATLAS_PAGE_SIZE, height: ATLAS_PAGE_SIZE, depthOrArrayLayers: clampedPages },
      format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const atlasStorageView = atlasTex.createView({
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: clampedPages,
    });
    const atlasSampleView = atlasTex.createView({
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: clampedPages,
    });
    const atlasSampler = device.createSampler({
      label: 'jpeg block cache linear sampler',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'nearest',
    });

    const srcArenaBuf = device.createBuffer({
      label: 'jpeg src arena init',
      size: 256,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const stateBuf = device.createBuffer({
      label: 'jpeg state init',
      size: 256,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const atomicBuf = device.createBuffer({
      label: 'jpeg atomic init',
      size: 256,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const indirectBuf = device.createBuffer({
      label: 'jpeg decode indirect args',
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
    });
    const decodeUniformBuf = device.createBuffer({
      label: 'jpeg decode params',
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const compactUniformBuf = device.createBuffer({
      label: 'jpeg compact params',
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const sampleUniformBuf = device.createBuffer({
      label: 'jpeg sample params',
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    return new JpegBlockCache(
      backend,
      clampedPages,
      totalSlots,
      sampleLayout,
      decodeLayout,
      compactLayout,
      decodeModule,
      compactModule,
      decodePipeline,
      resetQueuePipeline,
      compactPipeline,
      finalizePipeline,
      atlasTex,
      atlasStorageView,
      atlasSampleView,
      atlasSampler,
      srcArenaBuf,
      stateBuf,
      atomicBuf,
      indirectBuf,
      decodeUniformBuf,
      compactUniformBuf,
      sampleUniformBuf
    );
  }

  get sampleBindGroup(): GPUBindGroup {
    return this._sampleBindGroup;
  }

  get gpuBytes(): number {
    return this._gpuBytes;
  }

  hasCachedKey(cacheKey: string): boolean {
    const id = this._keyToId.get(cacheKey);
    return id !== undefined && this._textures[id] !== undefined;
  }

  /**
   * Plan A progressive mip streaming: merge newly fetched high-resolution JPEG mip(s) into a live
   * texture slot while preserving its `textureId`, rebuilding the GPU compressed arena seamlessly.
   */
  appendMipsToKey(
    cacheKey: string,
    extraMips: readonly IndexedJpegMip[]
  ):
    | {
        readonly width: number;
        readonly height: number;
        readonly mipCount: number;
        readonly gpuBytes: number;
      }
    | undefined {
    if (this._destroyed || extraMips.length === 0) {
      return undefined;
    }
    const id = this._keyToId.get(cacheKey);
    const existing = id !== undefined ? this._textures[id] : undefined;
    if (existing === undefined) {
      return undefined;
    }
    const seenWidths = new Set(existing.mips.map((m) => m.width));
    const additions = extraMips.filter((m) => !seenWidths.has(m.width));
    if (additions.length === 0) {
      const top = existing.mips[0]!;
      return {
        width: top.width,
        height: top.height,
        mipCount: existing.mips.length,
        gpuBytes: existing.compressedArenaBytes,
      };
    }
    const merged = [...existing.mips, ...additions].sort((a, b) => b.width - a.width);
    const updated: RegisteredJpegTexture = {
      id: existing.id,
      cacheKey: existing.cacheKey,
      name: existing.name,
      mips: merged,
      packedHuffman: prepackMipHuffmanWords(merged),
      compressedArenaBytes: computeCompressedArenaBytes(merged),
      refCount: existing.refCount,
    };
    this._textures[existing.id] = updated;
    this._rebuildArenasAndPrewarm();
    const top = merged[0]!;
    return {
      width: top.width,
      height: top.height,
      mipCount: merged.length,
      gpuBytes: updated.compressedArenaBytes,
    };
  }

  registerIndexedBatch(items: readonly JpegBlockIndexedBatchItem[]): readonly JpegBlockMaterialHandle[] {
    let needsRebuild = false;
    const handles: JpegBlockMaterialHandle[] = [];

    for (const item of items) {
      let existingId = this._keyToId.get(item.cacheKey);
      let rec = existingId !== undefined ? this._textures[existingId] : undefined;
      if (rec === undefined) {
        if (item.mips === undefined || item.mips.length === 0) {
          throw new Error(`JpegBlockCache missing indexed mips for "${item.name}".`);
        }
        const sortedMips = [...item.mips].sort((a, b) => b.width - a.width);
        let slotId = this._textures.indexOf(undefined);
        if (slotId < 0) {
          slotId = this._textures.length;
          this._textures.push(undefined);
        }
        rec = {
          id: slotId,
          cacheKey: item.cacheKey,
          name: item.name,
          mips: sortedMips,
          packedHuffman: prepackMipHuffmanWords(sortedMips),
          compressedArenaBytes: computeCompressedArenaBytes(sortedMips),
          refCount: 0,
        };
        this._textures[slotId] = rec;
        this._keyToId.set(item.cacheKey, slotId);
        existingId = slotId;
        needsRebuild = true;
      }
      rec.refCount += 1;
      const ownedRec = rec;
      let released = false;
      const baseMip = ownedRec.mips[0]!;
      handles.push({
        textureId: ownedRec.id,
        mipCount: ownedRec.mips.length,
        width: baseMip.width,
        height: baseMip.height,
        gpuBytes: ownedRec.compressedArenaBytes,
        bindGroup: this._sampleBindGroup,
        release: () => {
          if (released) {
            return;
          }
          released = true;
          ownedRec.refCount -= 1;
          if (ownedRec.refCount <= 0) {
            this._keyToId.delete(ownedRec.cacheKey);
            this._textures[ownedRec.id] = undefined;
            while (this._textures.length > 0 && this._textures[this._textures.length - 1] === undefined) {
              this._textures.pop();
            }
          }
        },
      });
    }

    if (needsRebuild) {
      this._rebuildArenasAndPrewarm();
    }

    // Refresh bindGroup reference on returned handles after any arena rebuild.
    return handles.map((h) => ({ ...h, bindGroup: this._sampleBindGroup }));
  }

  async loadMaterial(params: {
    readonly name: string;
    readonly mipUrls: readonly string[];
    readonly fetchBytes: (url: string) => Promise<ArrayBuffer>;
    readonly signal: AbortSignal;
  }): Promise<JpegBlockMaterialHandle> {
    const { name, mipUrls, fetchBytes, signal } = params;
    signal.throwIfAborted();
    const cacheKey = mipUrls.join('|');
    if (this.hasCachedKey(cacheKey)) {
      return this.registerIndexedBatch([{ name, cacheKey }])[0]!;
    }
    const buffers = await Promise.all(mipUrls.map((u) => fetchBytes(u)));
    signal.throwIfAborted();
    const indexedMips = buffers.map((b) => indexJpegTexture(b));
    return this.registerIndexedBatch([{ name, cacheKey, mips: indexedMips }])[0]!;
  }

  encodePrePass(
    encoder: GPUCommandEncoder,
    _draws: readonly MountedJpegBlockDrawRef[],
    _viewBuffer: GPUBuffer,
    _drawBuffer: GPUBuffer
  ): void {
    if (this._destroyed || this._totalMips === 0) {
      return;
    }
    const resetPl = this._resetQueuePipeline.pipeline;
    const compactPl = this._compactPipeline.pipeline;
    const finalPl = this._finalizePipeline.pipeline;
    const decodePl = this._decodePipeline.pipeline;
    if (!resetPl || !compactPl || !finalPl || !decodePl) {
      return;
    }

    const pass = encoder.beginComputePass({ label: 'jpeg block-cache compact & decode' });
    pass.setBindGroup(0, this._compactBindGroup);
    pass.setPipeline(resetPl);
    pass.dispatchWorkgroups(1, 1, 1);

    pass.setPipeline(compactPl);
    pass.dispatchWorkgroups(Math.max(1, Math.ceil(this._flagWords / 64)), 1, 1);

    pass.setPipeline(finalPl);
    pass.dispatchWorkgroups(1, 1, 1);

    pass.setPipeline(decodePl);
    pass.setBindGroup(0, this._decodeBindGroup);
    pass.dispatchWorkgroupsIndirect(this._indirectBuf, 0);
    pass.end();
  }

  settle(_submitted: boolean): void {
    // Decode queue is self-contained on GPU; no host rollback state required.
  }

  private _rebuildArenasAndPrewarm(): void {
    const texCount = this._textures.length;
    let totalMips = 0;
    let totalKeys = 0;
    let totalMcuIndexWords = 0;
    let totalOnlyAcBytes = 0;
    for (const tex of this._textures) {
      if (tex === undefined) {
        continue;
      }
      for (const mip of tex.mips) {
        totalMips++;
        const kgW = Math.max(1, Math.ceil(mip.width / ATLAS_INNER_SIZE));
        const kgH = Math.max(1, Math.ceil(mip.height / ATLAS_INNER_SIZE));
        totalKeys += kgW * kgH;
        totalMcuIndexWords += mip.mcuIndex.length;
        totalOnlyAcBytes += mip.onlyAcData.byteLength;
      }
    }
    totalKeys = Math.max(1, totalKeys);
    const onlyAcWords = Math.max(1, Math.ceil(totalOnlyAcBytes / 4));
    const huffmanWords = Math.max(1, totalMips * 6 * JPEG_HUFFMAN_TABLE_STRIDE);
    const quantWords = Math.max(1, totalMips * 2 * JPEG_QUANT_TABLE_STRIDE);

    const alignWords = (w: number): number => Math.ceil(Math.max(1, w) / 64) * 64;
    let cursor = 0;
    const texMetaOff = cursor;
    cursor += alignWords(texCount * TEX_META_STRIDE);
    const mipInfoOff = cursor;
    cursor += alignWords(totalMips * MIP_INFO_STRIDE);
    const mcuIdxOff = cursor;
    cursor += alignWords(totalMcuIndexWords);
    const onlyAcOff = cursor;
    cursor += alignWords(onlyAcWords);
    const huffOff = cursor;
    cursor += alignWords(huffmanWords);
    const quantOff = cursor;
    cursor += alignWords(quantWords);

    const srcWords = new Uint32Array(cursor);
    const srcFloats = new Float32Array(srcWords.buffer);
    // Write onlyAcData directly into the little-endian u32 storage buffer (zero intermediate copy/loop).
    const onlyAcDstBytes = new Uint8Array(srcWords.buffer, onlyAcOff * 4, onlyAcWords * 4);

    const flagWords = Math.max(1, Math.ceil(totalKeys / 32));
    const initAtomics = new Uint32Array(4 + flagWords * 2);

    let mipCursor = 0;
    let keyCursor = 0;
    let mcuCursor = 0;
    let acByteCursor = 0;

    for (let t = 0; t < texCount; t++) {
      const tex = this._textures[t];
      const tmBase = texMetaOff + t * TEX_META_STRIDE;
      if (tex === undefined) {
        srcWords[tmBase + 0] = 0;
        srcWords[tmBase + 1] = 0;
        srcWords[tmBase + 2] = 1;
        srcWords[tmBase + 3] = 1;
        continue;
      }
      const firstMip = mipCursor;
      const baseMip = tex.mips[0]!;
      srcWords[tmBase + 0] = firstMip;
      srcWords[tmBase + 1] = tex.mips.length;
      srcWords[tmBase + 2] = baseMip.width;
      srcWords[tmBase + 3] = baseMip.height;

      for (let m = 0; m < tex.mips.length; m++) {
        const mip = tex.mips[m]!;
        const kgW = Math.max(1, Math.ceil(mip.width / ATLAS_INNER_SIZE));
        const kgH = Math.max(1, Math.ceil(mip.height / ATLAS_INNER_SIZE));
        const spanX = Math.max(1, Math.floor(ATLAS_INNER_SIZE / mip.mcuPixelWidth));
        const spanY = Math.max(1, Math.floor(ATLAS_INNER_SIZE / mip.mcuPixelHeight));

        const miBase = mipInfoOff + mipCursor * MIP_INFO_STRIDE;
        srcWords[miBase + 0] = mip.width;
        srcWords[miBase + 1] = mip.height;
        srcWords[miBase + 2] = kgW;
        srcWords[miBase + 3] = kgH;
        srcWords[miBase + 4] = mcuCursor;
        srcWords[miBase + 5] = acByteCursor;
        srcWords[miBase + 6] = mip.onlyAcData.byteLength;
        srcWords[miBase + 7] = mipCursor * 6 * JPEG_HUFFMAN_TABLE_STRIDE;
        srcWords[miBase + 8] = mipCursor * 2 * JPEG_QUANT_TABLE_STRIDE;
        srcWords[miBase + 9] = keyCursor;
        srcWords[miBase + 10] = mip.mcuGridWidth;
        srcWords[miBase + 11] = mip.mcuGridHeight;
        srcWords[miBase + 12] = spanX;
        srcWords[miBase + 13] = spanY;
        srcWords[miBase + 14] = mip.mcuPixelWidth;
        srcWords[miBase + 15] = mip.mcuPixelHeight;
        srcWords[miBase + 16] = mip.lumaBlocksWide;
        srcWords[miBase + 17] = mip.lumaBlocksHigh;
        srcWords[miBase + 18] = mip.blocksPerMcu;
        srcWords[miBase + 19] = 0;

        srcWords.set(mip.mcuIndex, mcuIdxOff + mcuCursor);
        onlyAcDstBytes.set(mip.onlyAcData, acByteCursor);
        srcWords.set(tex.packedHuffman[m]!, huffOff + mipCursor * 6 * JPEG_HUFFMAN_TABLE_STRIDE);
        srcFloats.set(mip.quantTables[0], quantOff + (mipCursor * 2 + 0) * JPEG_QUANT_TABLE_STRIDE);
        srcFloats.set(mip.quantTables[1], quantOff + (mipCursor * 2 + 1) * JPEG_QUANT_TABLE_STRIDE);

        // Pre-request the coarsest mip(s) (<= 128px or last mip) so frame 1 renders immediately with zero black blocks!
        if (m === tex.mips.length - 1 || (mip.width <= 128 && mip.height <= 128)) {
          const kCount = kgW * kgH;
          for (let k = 0; k < kCount; k++) {
            const key = keyCursor + k;
            initAtomics[4 + (key >> 5)] = (initAtomics[4 + (key >> 5)]! | (1 << (key & 31))) >>> 0;
          }
        }

        keyCursor += kgW * kgH;
        mcuCursor += mip.mcuIndex.length;
        acByteCursor += mip.onlyAcData.byteLength;
        mipCursor++;
      }
    }

    const device = this._backend.device;
    this._srcArenaBuf.destroy();
    this._stateBuf.destroy();
    this._atomicBuf.destroy();

    this._srcArenaBuf = device.createBuffer({
      label: `jpeg src arena (${srcWords.byteLength} B)`,
      size: srcWords.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this._srcArenaBuf, 0, srcWords);

    const stateWordsCount = totalKeys + this._totalSlots + MAX_DECODE_QUEUE_PER_FRAME * 2;
    const initState = new Uint32Array(stateWordsCount);
    initState.fill(INVALID_SLOT, 0, totalKeys + this._totalSlots);
    this._stateBuf = device.createBuffer({
      label: `jpeg state buf (${initState.byteLength} B)`,
      size: initState.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this._stateBuf, 0, initState);

    this._atomicBuf = device.createBuffer({
      label: `jpeg atomic buf (${initAtomics.byteLength} B)`,
      size: initAtomics.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this._atomicBuf, 0, initAtomics);

    const decodeCfg = new Uint32Array([
      ATLAS_PAGE_SIZE,
      ATLAS_SLOT_PITCH,
      ATLAS_INNER_SIZE,
      ATLAS_GUARD_BAND,
      ATLAS_SLOTS_PER_ROW,
      ATLAS_SLOTS_PER_PAGE,
      this._pageCount,
      this._totalSlots,
      totalKeys,
      MAX_DECODE_QUEUE_PER_FRAME,
      mipInfoOff,
      mcuIdxOff,
      onlyAcOff,
      onlyAcWords,
      huffOff,
      quantOff,
    ]);
    device.queue.writeBuffer(this._decodeUniformBuf, 0, decodeCfg);

    const compactCfg = new Uint32Array([
      totalKeys,
      this._totalSlots,
      MAX_DECODE_QUEUE_PER_FRAME,
      totalMips,
      mipInfoOff,
      0,
      0,
      0,
    ]);
    device.queue.writeBuffer(this._compactUniformBuf, 0, compactCfg);

    const sampleCfg = new Uint32Array([
      ATLAS_PAGE_SIZE,
      ATLAS_SLOT_PITCH,
      ATLAS_INNER_SIZE,
      ATLAS_GUARD_BAND,
      ATLAS_SLOTS_PER_ROW,
      ATLAS_SLOTS_PER_PAGE,
      this._pageCount,
      this._totalSlots,
      totalKeys,
      texCount,
      texMetaOff,
      mipInfoOff,
    ]);
    device.queue.writeBuffer(this._sampleUniformBuf, 0, sampleCfg);

    this._totalKeys = totalKeys;
    this._totalMips = totalMips;
    this._flagWords = flagWords;
    const atlasBytes = ATLAS_PAGE_SIZE * ATLAS_PAGE_SIZE * 4 * this._pageCount;
    this._gpuBytes = atlasBytes + srcWords.byteLength + initState.byteLength + initAtomics.byteLength;

    this._decodeBindGroup = this._buildDecodeBindGroup();
    this._compactBindGroup = this._buildCompactBindGroup();
    this._sampleBindGroup = this._buildSampleBindGroup();

    // Immediately decode the pre-marked coarse tail so frame 1 has resident pixels!
    const enc = device.createCommandEncoder({ label: 'jpeg block-cache prewarm coarse tail' });
    this.encodePrePass(enc, [], this._decodeUniformBuf, this._decodeUniformBuf);
    device.queue.submit([enc.finish()]);
  }

  private _buildDecodeBindGroup(): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label: 'jpeg decode bg',
      layout: this._decodeLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._srcArenaBuf } },
        { binding: 1, resource: { buffer: this._stateBuf } },
        { binding: 2, resource: { buffer: this._atomicBuf } },
        { binding: 3, resource: this._atlasStorageView },
        { binding: 4, resource: { buffer: this._decodeUniformBuf } },
      ],
    });
  }

  private _buildCompactBindGroup(): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label: 'jpeg compact bg',
      layout: this._compactLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._srcArenaBuf } },
        { binding: 1, resource: { buffer: this._stateBuf } },
        { binding: 2, resource: { buffer: this._atomicBuf } },
        { binding: 3, resource: { buffer: this._indirectBuf } },
        { binding: 4, resource: { buffer: this._compactUniformBuf } },
      ],
    });
  }

  private _buildSampleBindGroup(): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label: 'jpeg sample bg',
      layout: this.bindGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._sampleUniformBuf } },
        { binding: 1, resource: { buffer: this._srcArenaBuf } },
        { binding: 2, resource: { buffer: this._stateBuf } },
        { binding: 3, resource: { buffer: this._atomicBuf } },
        { binding: 4, resource: this._atlasSampleView },
        { binding: 5, resource: this._atlasSampler },
      ],
    });
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._backend.pipelineCompiler.release(this._decodePipeline);
    this._backend.pipelineCompiler.release(this._resetQueuePipeline);
    this._backend.pipelineCompiler.release(this._compactPipeline);
    this._backend.pipelineCompiler.release(this._finalizePipeline);
    this._backend.shaderCompiler.release(this._decodeModule);
    this._backend.shaderCompiler.release(this._compactModule);
    this._atlasTex.destroy();
    this._srcArenaBuf.destroy();
    this._stateBuf.destroy();
    this._atomicBuf.destroy();
    this._indirectBuf.destroy();
    this._decodeUniformBuf.destroy();
    this._compactUniformBuf.destroy();
    this._sampleUniformBuf.destroy();
  }
}
