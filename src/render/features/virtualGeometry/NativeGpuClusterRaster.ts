import type { NaniteCullPhase, NaniteSurfacePhase } from '../../pipeline/contracts/SceneGeometryWork.js';
import type { OcclusionPass, OcclusionBatch } from '../occlusion/OcclusionPass.js';
import type { NaniteDrawStatistics, DrawCounterBinding } from './NaniteDrawStatistics.js';
import type { NativeGlassOit } from './NativeGlassOit.js';
import { Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { GpuBufferPool, GpuBufferAllocation } from '../../gpu/buffers/GpuBufferPool.js';
import type { ManagedBufferBacking } from '../../gpu/buffers/GpuBufferManager.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import { scenePassDefinitions } from '../../pipeline/scenePassDefinitions.js';
import type { ModelProjectionUniform, ModelViewUniforms } from '../model/ModelViewUniforms.js';
import { writeModelProjection } from '../model/writeModelProjection.js';
import type { NativeGeometryStreams } from './NativeGeometryPool.js';
import type { NativeGpuLodBatch } from './NativeGpuLodBatch.js';
import type { TemporalGeometry } from '../temporalReconstruction/TemporalGeometry.js';
import highLow from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import listCode from './shaders/nativeClusterList.wgsl';
import rootFrustumCode from './shaders/nativeRootFrustum.wgsl';
import rasterCode from './shaders/nativeClusterRaster.wgsl';

const lanesPerGroup = 64;
const placementsPerGroup = 4;
const bandsPerMode = 5;
const modesPerBank = 3;
const binsPerBank = bandsPerMode * modesPerBank;
const indirectRecordBytes = 16;
const noBank = 0xffffffff;
const inactivePageBounds = new Float32Array(8);
const entryPoints = ['countClusters', 'allocateBins', 'scatterClusters'] as const;

interface SelectionGroup {
  readonly mapping: Uint32Array<ArrayBuffer>;
  readonly mappingBuffer: GPUBuffer;
  readonly mappingOffset: number;
  readonly group: GPUBindGroup;
  readonly componentCount: number;
}

interface ComponentLocation {
  readonly ordinalBase: number;
  readonly parentBase: number;
  readonly component: number;
  readonly firstCluster: number;
  readonly pageClusterBase: Uint32Array;
  readonly group: SelectionGroup;
}

export interface NativeClusterListRange {
  readonly component: number;
  readonly listWord: number;
  readonly pageClusterBase: Uint32Array;
  readonly rootBank: number | undefined;
}

interface ClusterListSource {
  readonly arguments: GPUBuffer;
  readonly ranges: readonly NativeClusterListRange[];
}
interface OpaqueClusterBuffers {
  stage: OcclusionPass;
  bankOffsets: GPUBuffer;
  bankOffsetStride: number;
  previousView: GPUBufferBinding;
  previousMatrices: GPUBufferBinding;
  parentOffset: number;
  parentCount: number;
  rangeOffset: number;
  recoveryQueue: GPUBufferBinding;
  recoveryArgs: GPUBufferBinding;
  queueGroup?: GPUBindGroup;
  cutParents?: GPUBindGroup;
  group?: GPUBindGroup;
  parentMain?: GPUBindGroup;
  parentPost?: GPUBindGroup;
  parentPyramid?: GPUTextureView;
  pyramid?: GPUTextureView;
  bounds: GPUBuffer;
  references: GPUBuffer;
  indirect: GPUBuffer;
}
interface OpaqueBank {
  boundsGroup: GPUBindGroup;
  mainEntries: GPUBindGroupEntry[];
  mainGroup?: GPUBindGroup;
  filterEntries: GPUBindGroupEntry[];
  filterGroup?: GPUBindGroup;
  pyramid?: GPUTextureView;
}

interface RasterPlacement {
  readonly projection: ModelProjectionUniform;
  readonly color: readonly number[];
  readonly anchorHigh: readonly number[];
  readonly anchorLow: readonly number[];
  /** 1/2/3 select the original CCW/CW/two-sided pipeline state. */
  readonly mode: number;
  readonly blend?: boolean;
}

/** Bins the selected opaque clusters against the collection's existing geometry BANKs and surface pass. */
export class NativeGpuClusterRaster {
  private readonly _groups: SelectionGroup[] = [];
  private readonly _components: ComponentLocation[];
  private readonly _modes: Uint32Array<ArrayBuffer>;
  private readonly _placementBytes: ArrayBuffer;
  private readonly _placementFloats: Float32Array<ArrayBuffer>;
  private readonly _placementWords: Uint32Array<ArrayBuffer>;
  private readonly _projected: Float32Array<ArrayBuffer>;
  private readonly _previousProjected: Float32Array<ArrayBuffer>;
  private readonly _projectionIds = new Map<ModelProjectionUniform, number>();
  private readonly _projectionsUsed: ModelProjectionUniform[] = [];
  private readonly _previousViewElements = new Float64Array(16);
  private readonly _historyProduct = new Float64Array(16);
  private readonly _lastPreviousView = new Matrix4();
  private readonly _rasterFrame = new Float32Array(28);
  private readonly _cutWords = new Uint32Array(8);
  private readonly _cutClipJitter = new Float32Array(this._cutWords.buffer, 24, 2);
  private _rootFrustum?: {
    pipeline: PipelineHandle<GPUComputePipeline>;
    group: GPUBindGroup;
    width: number;
    height: number;
  };
  private _previousProjectionCount = -1;
  private _cutEpoch = 0;
  private _cutEncoded = false;
  private _surfaceEncoded = false;
  private _lastSurfaceSerial = -1;
  private _lastSurfaceFiltered = false;
  private _surfaceHistory = -1;
  private _lastSurfaceHistory = -1;
  private _rasterFrameDirty = true;
  private _clusterCount = 0;
  private _pageCount = 0;
  private _hasMissingBoxes = false;
  private _maskedGlass = false;
  private _drawCounter: DrawCounterBinding | undefined;
  private _filteredFrame = false;
  private _historyViewRevision = -1;
  private readonly _historyView = new Float32Array(24);
  private readonly _postBundles: GPURenderBundle[][] = [];
  private _acceptedVisibility = false;
  private readonly _opaqueBanks = new Map<number, OpaqueBank>();
  private readonly _visibleBundles: GPURenderBundle[][] = [];
  private readonly _bundles: GPURenderBundle[][] = [];
  private readonly _indexRanges: GpuBufferAllocation[] = [];
  private readonly _mappedBanks = new Set<number>();
  private readonly _pickBanks = new Map<number, { base: GPUBindGroup; visible?: GPUBindGroup }>();
  private readonly _glassBanks = new Map<number, GPUBindGroup>();
  private _view: ModelViewUniforms | undefined;
  private _projectedRevision = -1;
  private _projectedCount = 0;
  encodes = 0;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _clusterCapacity: number,
    private readonly _binCount: number,
    private readonly _bankStride: number,
    private readonly _listLayout: GPUBindGroupLayout,
    private readonly _geometry: readonly NativeGeometryStreams[],
    private readonly _surfaceLayout: GPUBindGroupLayout,
    private readonly _indexPool: GpuBufferPool | undefined,
    private readonly _surfaceFormats: readonly GPUTextureFormat[][],
    private readonly _rasterFrameGroup: GPUBindGroup,
    private readonly _modules: readonly ShaderModuleHandle[],
    private readonly _listPipelines: readonly PipelineHandle<GPUComputePipeline>[],
    private readonly _surfacePipelines: readonly PipelineHandle<GPURenderPipeline>[],
    private readonly _buffers: ManagedBufferBacking[],
    private readonly _references: GPUBuffer,
    private readonly _bins: GPUBuffer,
    private readonly _indirect: GPUBuffer,
    private readonly _feedback: GPUBuffer,
    private readonly _cullModes: GPUBuffer,
    private readonly _placements: GPUBuffer,
    private readonly _projections: GPUBuffer,
    private readonly _previousProjections: GPUBuffer,
    private readonly _rasterUniform: GPUBuffer,
    private readonly _lastSelected: GPUBuffer,
    private readonly _epochUniform: GPUBuffer,
    private readonly _occlusion: OcclusionBatch | undefined,
    private readonly _opaque: OpaqueClusterBuffers | undefined,
    componentCount: number
  ) {
    this._components = new Array(componentCount);
    this._modes = new Uint32Array(componentCount);
    this._placementBytes = new ArrayBuffer(componentCount * 64);
    this._placementFloats = new Float32Array(this._placementBytes);
    this._placementWords = new Uint32Array(this._placementBytes);
    this._projected = new Float32Array(componentCount * 16);
    this._previousProjected = new Float32Array(componentCount * 16);
    this._rasterFrame[26] = 1;
  }

  /** Decide once after directory admission. An oversized collection retains its indexed renderer. */
  static supports(device: GPUDevice, componentCount: number, clusterCount: number): boolean {
    const limits = device.limits;
    const storageBytes = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
    return (
      limits.maxStorageBuffersPerShaderStage >= 8 &&
      Math.max(clusterCount * 8, componentCount * 64) <= storageBytes
    );
  }

  /** Allocate one bounded global reference list. Every admitted placement cluster can contribute at most once. */
  static async create(
    backend: WebGPUBackend,
    geometry: readonly NativeGeometryStreams[],
    componentCount: number,
    clusterCapacity: number,
    maximumGeometryBanks = geometry.length,
    indexPool?: GpuBufferPool,
    translucent = false,
    opaqueStage?: OcclusionPass,
    pageCount = 0
  ): Promise<NativeGpuClusterRaster> {
    const buffers: ManagedBufferBacking[] = [];
    const modules: ShaderModuleHandle[] = [];
    const listPipelines: PipelineHandle<GPUComputePipeline>[] = [];
    const surfacePipelines: PipelineHandle<GPURenderPipeline>[] = [];
    const storage = GPUBufferUsage.STORAGE;
    const written = storage | GPUBufferUsage.COPY_DST;
    const observed = storage | GPUBufferUsage.COPY_SRC;
    try {
      const bankStride = translucent ? binsPerBank * 2 : binsPerBank;
      const binCount = maximumGeometryBanks * bankStride;
      const parentOffset = pageCount
        ? Math.ceil((clusterCapacity * 32) / backend.device.limits.minStorageBufferOffsetAlignment) *
          backend.device.limits.minStorageBufferOffsetAlignment
        : clusterCapacity * 32;
      const boxBytes = parentOffset + (pageCount ? (pageCount + 1) * 32 : 0);
      const bindingLimit = Math.min(
        backend.device.limits.maxBufferSize,
        backend.device.limits.maxStorageBufferBindingSize
      );
      const rangeOffset = pageCount && boxBytes + pageCount * 16 <= bindingLimit ? boxBytes : 0;
      const boundsBytes = rangeOffset ? boxBytes + pageCount * 16 : boxBytes;
      const cullOpaque =
        opaqueStage &&
        boundsBytes <=
          Math.min(backend.device.limits.maxBufferSize, backend.device.limits.maxStorageBufferBindingSize);
      if (cullOpaque) {
        await opaqueStage.prepareClusterPrograms();
      }
      const references = allocate(backend, buffers, 'references', clusterCapacity * 8, observed);
      const bins = allocate(
        backend,
        buffers,
        'bin words',
        (1 + binCount * 3) * 4,
        written | GPUBufferUsage.COPY_SRC
      );
      const indirect = allocate(
        backend,
        buffers,
        'indirect',
        binCount * indirectRecordBytes,
        observed | GPUBufferUsage.INDIRECT
      );
      const feedback = allocate(
        backend,
        buffers,
        'feedback',
        componentCount * 20,
        written | GPUBufferUsage.COPY_SRC
      );
      // Queue storage shares the placement modes' lifetime. The two slices are used by different dispatches.
      const storageAlignment = backend.device.limits.minStorageBufferOffsetAlignment;
      const queueOffset = Math.ceil((componentCount * 4) / storageAlignment) * storageAlignment;
      const queueBytes = 16 + 4 * (pageCount + clusterCapacity);
      const useQueue = cullOpaque && rangeOffset > 0;
      const cullModes = allocate(
        backend,
        buffers,
        'placement cull modes',
        useQueue ? queueOffset + queueBytes : componentCount * 4,
        written
      );
      const placements = allocate(backend, buffers, 'placements', componentCount * 64, written);
      // Keep both camera generations in one backing. A nine-tile handoff can own many rasters simultaneously.
      const matrixBytes = componentCount * 64;
      const uniformAlignment = backend.device.limits.minUniformBufferOffsetAlignment;
      const historyOffset = Math.ceil(matrixBytes / storageAlignment) * storageAlignment;
      const cameraOffset = Math.ceil((historyOffset + matrixBytes) / uniformAlignment) * uniformAlignment;
      const projections = allocate(
        backend,
        buffers,
        'projections',
        cullOpaque ? cameraOffset + 96 : matrixBytes,
        cullOpaque ? written | GPUBufferUsage.UNIFORM : written
      );
      const previousProjections = allocate(
        backend,
        buffers,
        'past projections',
        componentCount * 64,
        written
      );
      const dispatchOffset = Math.ceil(112 / storageAlignment) * storageAlignment;
      const rasterUniform = allocate(
        backend,
        buffers,
        'raster view and HDR scale',
        useQueue ? dispatchOffset + 12 : 112,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | (useQueue ? storage | GPUBufferUsage.INDIRECT : 0)
      );
      const epochUniform = allocate(
        backend,
        buffers,
        'cut epoch',
        32,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const lastSelected = allocate(
        backend,
        buffers,
        'previous selected epochs',
        clusterCapacity * (cullOpaque ? 12 : 4),
        storage
      );
      const listLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: Array.from({ length: 10 }, (_, binding) => ({
          binding,
          visibility: GPUShaderStage.COMPUTE,
          buffer: {
            type: binding === 0 || binding === 9 ? 'uniform' : binding < 4 ? 'read-only-storage' : 'storage',
          },
        })),
      });
      const surfaceLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: Array.from({ length: 7 }, (_, binding) => ({
          binding,
          visibility: GPUShaderStage.VERTEX,
          buffer: { type: 'read-only-storage' },
        })),
      });
      // Exactly the group-1 ABI of ModelViewUniforms. Its prepared bind group is supplied at first publication.
      const view = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 96 } },
        ],
      });
      const rasterLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
            buffer: { type: 'uniform', minBindingSize: 112 },
          },
        ],
      });
      const rasterFrameGroup = await backend.createBindGroup({
        label: 'native cluster HDR and temporal view',
        layout: rasterLayout.layout,
        entries: storageBindings([rasterUniform]),
      });
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const computeLayout = await backend.pipelineLayouts.getOrCreate([listLayout, empty, empty, empty]);
      const renderLayout = await backend.pipelineLayouts.getOrCreate([
        surfaceLayout,
        view,
        rasterLayout,
        empty,
      ]);
      const listModule = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: cullOpaque ? 'nativeCluster.list.occlusion' : 'nativeCluster.list',
          stage: 'compute',
          entryPoints,
          code: cullOpaque
            ? listCode.replace(
                '/*PUBLISH_OCCLUSION_ORDINAL*/',
                'lastSelected[arrayLength(&lastSelected)/3u+destination]=cluster;'
              )
            : listCode,
        }),
      });
      modules.push(listModule);
      for (const entryPoint of entryPoints) {
        listPipelines.push(
          await backend.pipelineCompiler.acquireCompute({
            layout: computeLayout,
            compute: { module: listModule, entryPoint },
          })
        );
      }
      const vertex = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'nativeCluster.vertex',
          stage: 'vertex',
          entryPoints: ['drawCluster', 'drawTemporalCluster'],
          code: highLow + rasterCode,
        }),
      });
      modules.push(vertex);
      const fragment = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'nativeCluster.fragment',
          stage: 'fragment',
          entryPoints: ['shadeCluster', 'shadeTemporalCluster'],
          code: highLow + rasterCode,
        }),
      });
      modules.push(fragment);
      const surfaceFormats: GPUTextureFormat[][] = [
        [backend.format],
        ['rgba16float'],
        ['rgba16float', 'rg16float', 'rg32float'],
      ];
      // Larger legacy allocations retain their original direct renderer.
      const bankOffsetStride = Math.max(16, backend.device.limits.minUniformBufferOffsetAlignment);
      const bankOffsetBytes = (maximumGeometryBanks - 1) * bankOffsetStride + 16;
      const opaque = cullOpaque
        ? {
            stage: opaqueStage,
            bankOffsets: allocate(
              backend,
              buffers,
              'opaque BANK offsets',
              bankOffsetBytes,
              GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
            ),
            bankOffsetStride,
            bounds: allocate(backend, buffers, 'opaque cluster bounds', boundsBytes, written),
            parentOffset,
            parentCount: pageCount,
            recoveryQueue: { buffer: cullModes, offset: queueOffset, size: queueBytes },
            recoveryArgs: { buffer: rasterUniform, offset: dispatchOffset, size: 12 },
            rangeOffset,
            previousView: { buffer: projections, offset: cameraOffset, size: 96 },
            previousMatrices: { buffer: projections, offset: historyOffset, size: matrixBytes },
            references: allocate(
              backend,
              buffers,
              'visible opaque references',
              (clusterCapacity + binCount) * 8,
              observed
            ),
            indirect: allocate(
              backend,
              buffers,
              'visible opaque indirect',
              2 * binCount * indirectRecordBytes,
              observed | GPUBufferUsage.INDIRECT
            ),
          }
        : undefined;
      if (opaque) {
        // Reserve all BANK offsets before publishing this raster. New page addresses then only bind a range.
        const offsets = new Uint32Array(bankOffsetBytes / 4);
        for (let bank = 0; bank < maximumGeometryBanks; bank++) {
          offsets[(bank * bankOffsetStride) / 4] = bank * bankStride;
        }
        backend.device.queue.writeBuffer(opaque.bankOffsets, 0, offsets);
      }
      for (const formats of surfaceFormats) {
        const temporal = formats.length === 3;
        for (const primitive of [
          { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
          { topology: 'triangle-list', frontFace: 'cw', cullMode: 'back' },
          { topology: 'triangle-list', cullMode: 'none' },
        ] as const) {
          surfacePipelines.push(
            await backend.pipelineCompiler.acquireRender({
              layout: renderLayout,
              vertex: { module: vertex, entryPoint: temporal ? 'drawTemporalCluster' : 'drawCluster' },
              fragment: {
                module: fragment,
                entryPoint: temporal ? 'shadeTemporalCluster' : 'shadeCluster',
                targets: formats.map((format) => ({ format })),
              },
              primitive,
              depthStencil: {
                format: 'depth32float',
                depthWriteEnabled: true,
                depthCompare: 'greater-equal',
              },
            })
          );
        }
      }
      return new NativeGpuClusterRaster(
        backend,
        clusterCapacity,
        binCount,
        bankStride,
        listLayout.layout,
        geometry,
        surfaceLayout.layout,
        indexPool,
        surfaceFormats,
        rasterFrameGroup,
        modules,
        listPipelines,
        surfacePipelines,
        buffers,
        references,
        bins,
        indirect,
        feedback,
        cullModes,
        placements,
        projections,
        previousProjections,
        rasterUniform,
        lastSelected,
        epochUniform,
        translucent
          ? {
              bounds: allocate(
                backend,
                buffers,
                'occlusion bound',
                32,
                GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
              ),
              args: allocate(
                backend,
                buffers,
                'visible glass indirect',
                binCount * indirectRecordBytes,
                observed | GPUBufferUsage.INDIRECT
              ),
            }
          : undefined,
        opaque,
        componentCount
      );
    } catch (error) {
      for (const pipeline of listPipelines) {
        backend.pipelineCompiler.release(pipeline);
      }
      for (const pipeline of surfacePipelines) {
        backend.pipelineCompiler.release(pipeline);
      }
      for (const module of modules) {
        backend.shaderCompiler.release(module);
      }
      for (const buffer of buffers) {
        backend.buffers!.releaseBacking(buffer);
      }
      throw error;
    }
  }

  /** Record the finite attachment families with the same BANKs and camera bindings. */
  attachView(view: ModelViewUniforms): void {
    this._view = view;
    if (this._indexPool === undefined) {
      for (let bank = 0; bank < this._geometry.length; bank++) {
        this._mappedBanks.add(bank);
      }
    }
    for (const bank of this._mappedBanks) {
      this._recordBank(bank, view);
    }
  }

  private _useBank(bank: number): void {
    if (bank === noBank || this._mappedBanks.has(bank)) {
      return;
    }
    this._mappedBanks.add(bank);
    if (this._view !== undefined) {
      this._recordBank(bank, this._view);
    }
  }

  private _recordBank(bank: number, view: ModelViewUniforms): void {
    const streams = this._geometry[bank]!;
    const group = this._backend.device.createBindGroup({
      label: 'native cluster raster BANK',
      layout: this._surfaceLayout,
      entries: storageBindings([
        streams.positions,
        streams.indices,
        this._references,
        this._bins,
        this._placements,
        this._projections,
        this._previousProjections,
      ]),
    });
    const pickBank: { base: GPUBindGroup; visible?: GPUBindGroup } = { base: group };
    this._pickBanks.set(bank, pickBank);
    if (this._bankStride > binsPerBank) {
      this._glassBanks.set(bank, group);
    }
    this._recordSurfaceBundles(bank, view, group, this._indirect, this._bundles);
    const opaque = this._opaque;
    if (opaque) {
      const visibleGroup = this._backend.device.createBindGroup({
        layout: this._surfaceLayout,
        entries: storageBindings([
          streams.positions,
          streams.indices,
          opaque.references,
          this._bins,
          this._placements,
          this._projections,
          this._previousProjections,
        ]),
      });
      pickBank.visible = visibleGroup;
      this._recordSurfaceBundles(bank, view, visibleGroup, opaque.indirect, this._visibleBundles);
      this._recordSurfaceBundles(
        bank,
        view,
        visibleGroup,
        opaque.indirect,
        this._postBundles,
        this._binCount
      );
      const bankOffset = { buffer: opaque.bankOffsets, offset: bank * opaque.bankOffsetStride, size: 16 };
      const boundsGroup = this._backend.device.createBindGroup({
        layout: opaque.stage.clusterBoundsPipeline.getBindGroupLayout(0),
        entries: [
          ...storageBindings([
            streams.positions,
            streams.indices,
            this._references,
            this._bins,
            opaque.bounds,
          ]),
          { binding: 5, resource: bankOffset },
          { binding: 6, resource: { buffer: this._lastSelected } },
        ],
      });
      const filterEntries = storageBindings([
        this._references,
        this._bins,
        opaque.bounds,
        this._placements,
        this._projections,
        opaque.references,
        opaque.indirect,
      ]).map((entry) => ({ ...entry, binding: entry.binding + 1 }));
      filterEntries.push(
        { binding: 8, resource: { buffer: view.viewSlot.buffer, offset: view.viewSlot.offset, size: 96 } },
        { binding: 9, resource: bankOffset },
        { binding: 10, resource: { buffer: this._lastSelected } }
      );
      const mainEntries = filterEntries.map((entry) =>
        entry.binding === 5
          ? { ...entry, resource: opaque.previousMatrices }
          : entry.binding === 8
            ? { ...entry, resource: opaque.previousView }
            : entry
      );
      this._opaqueBanks.set(bank, { boundsGroup, mainEntries, filterEntries });
    }
  }

  private _recordSurfaceBundles(
    bank: number,
    view: ModelViewUniforms,
    group: GPUBindGroup,
    args: GPUBuffer,
    bundles: GPURenderBundle[][],
    firstArgument = 0
  ): void {
    for (const [variant, formats] of this._surfaceFormats.entries()) {
      const encoder = this._backend.device.createRenderBundleEncoder({
        label: 'native cluster indirect',
        colorFormats: formats,
        depthStencilFormat: 'depth32float',
      });
      encoder.setBindGroup(0, group);
      encoder.setBindGroup(1, view.command.record.bindGroup!);
      encoder.setBindGroup(2, this._rasterFrameGroup);
      for (let mode = 0; mode < modesPerBank; mode++) {
        encoder.setPipeline(this._surfacePipelines[variant * modesPerBank + mode]!.pipeline!);
        const first = bank * this._bankStride + mode * bandsPerMode;
        for (let band = 0; band < bandsPerMode; band++) {
          encoder.drawIndirect(args, (firstArgument + first + band) * indirectRecordBytes);
        }
      }
      (bundles[variant] ??= []).push(encoder.finish());
    }
  }

  get hasClusterOcclusion(): boolean {
    return this._opaqueBanks.size > 0;
  }

  filterOpaqueClusters(pass: GPUComputePassEncoder, stage: OcclusionPass, phase: NaniteCullPhase): void {
    if (!this._opaqueBanks.size) {
      return;
    }
    const opaque = this._opaque!;
    const parentFirst = opaque.rangeOffset > 0 && !this._hasMissingBoxes;
    if (phase === 'queue') {
      if (parentFirst && this._historyView[19] !== 0) {
        opaque.queueGroup ??= this._backend.device.createBindGroup({
          layout: stage.finishRecoveryQueuePipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: opaque.recoveryQueue },
            { binding: 1, resource: opaque.recoveryArgs },
          ],
        });
        pass.setPipeline(stage.finishRecoveryQueuePipeline);
        pass.setBindGroup(0, opaque.queueGroup);
        pass.dispatchWorkgroups(1);
      }
      return;
    }
    const recovery = phase === 'post';
    if (!recovery && !stage.historyValid && this._historyView[19] !== 0) {
      this._historyView[19] = 0;
      this._backend.device.queue.writeBuffer(
        this._projections,
        opaque.previousView.offset! + 76,
        this._historyView.buffer,
        76,
        4
      );
    }
    if (parentFirst && stage.historyValid && this._historyView[19] !== 0) {
      if (opaque.parentPyramid !== stage.pyramidView) {
        const createGroup = (post: boolean) =>
          this._backend.device.createBindGroup({
            layout: stage.parentCandidatePipeline(post).getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: stage.pyramidView },
              { binding: 1, resource: { buffer: opaque.bounds } },
              { binding: 2, resource: { buffer: this._placements } },
              {
                binding: 3,
                resource: post
                  ? { buffer: this._projections, size: opaque.previousMatrices.size! }
                  : opaque.previousMatrices,
              },
              {
                binding: 4,
                resource: post
                  ? { buffer: this._view!.viewSlot.buffer, offset: this._view!.viewSlot.offset, size: 96 }
                  : opaque.previousView,
              },
              { binding: 5, resource: { buffer: this._lastSelected } },
              { binding: 6, resource: { buffer: this._epochUniform } },
              { binding: 7, resource: opaque.recoveryQueue },
            ],
          });
        opaque.parentMain = createGroup(false);
        opaque.parentPost = createGroup(true);
        opaque.parentPyramid = stage.pyramidView;
      }
      pass.setPipeline(stage.parentCandidatePipeline(recovery));
      pass.setBindGroup(0, recovery ? opaque.parentPost! : opaque.parentMain!);
      if (recovery) {
        pass.dispatchWorkgroupsIndirect(opaque.recoveryArgs.buffer, opaque.recoveryArgs.offset!);
      } else {
        const width = Math.min(
          opaque.parentCount,
          this._backend.device.limits.maxComputeWorkgroupsPerDimension
        );
        pass.dispatchWorkgroups(width, Math.ceil(opaque.parentCount / width));
      }
    } else if (!parentFirst && !recovery && stage.historyValid && opaque.parentCount) {
      if (opaque.pyramid !== stage.pyramidView) {
        opaque.group = this._backend.device.createBindGroup({
          layout: stage.pageVisibilityPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: stage.pyramidView },
            {
              binding: 1,
              resource: {
                buffer: opaque.bounds,
                offset: opaque.parentOffset,
                size: (opaque.parentCount + 1) * 32,
              },
            },
            { binding: 2, resource: { buffer: this._placements } },
            { binding: 3, resource: opaque.previousMatrices },
            { binding: 4, resource: opaque.previousView },
          ],
        });
        opaque.pyramid = stage.pyramidView;
      }
      pass.setPipeline(stage.pageVisibilityPipeline);
      pass.setBindGroup(0, opaque.group!);
      pass.dispatchWorkgroups(1);
    }
    if (
      !recovery &&
      (!opaque.parentCount || this._hasMissingBoxes) &&
      (!this._acceptedVisibility || this._cutEncoded)
    ) {
      pass.setPipeline(stage.clusterBoundsPipeline);
      for (const bank of this._opaqueBanks.values()) {
        pass.setBindGroup(0, bank.boundsGroup);
        pass.dispatchWorkgroups(binsPerBank);
      }
    }
    const pipeline = parentFirst
      ? stage.classifiedListPipeline(recovery)
      : recovery
        ? stage.clusterFilterPipeline
        : stage.clusterMainPipeline;
    pass.setPipeline(pipeline);
    for (const bank of this._opaqueBanks.values()) {
      if (bank.pyramid !== stage.pyramidView) {
        bank.mainGroup = this._backend.device.createBindGroup({
          layout: stage.clusterMainPipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: stage.pyramidView }, ...bank.mainEntries],
        });
        bank.filterGroup = this._backend.device.createBindGroup({
          layout: stage.clusterFilterPipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: stage.pyramidView }, ...bank.filterEntries],
        });
        bank.pyramid = stage.pyramidView;
      }
      pass.setBindGroup(0, recovery ? bank.filterGroup! : bank.mainGroup!);
      pass.dispatchWorkgroups(binsPerBank);
    }
    this._filteredFrame = recovery;
  }

  /** Install a selection group's cold mapping without changing existing page leases or relative offsets. */
  async addSelection(selection: NativeGpuLodBatch, componentIds: readonly number[]): Promise<void> {
    if (selection.output !== 'cluster-list') {
      throw new TypeError('Cluster rasterization requires a compact GPU LOD list.');
    }
    const storage = selection.borrowStorage();
    await this._addLists(
      storage.banks.map((source) => ({
        arguments: source.arguments,
        ranges: source.components.map((ordinal) => {
          const row = storage.components[ordinal]!;
          return {
            component: componentIds[ordinal]!,
            listWord: row.argumentWord,
            pageClusterBase: row.data.source.pageClusterBase,
            rootBank: row.installedRootBank,
          };
        }),
      }))
    );
  }

  /** Attach an admitted root cut in the same compact [count, ordinal, firstIndex, indexCount] ABI. */
  async addRootList(
    argumentsBuffer: GPUBuffer,
    ranges: readonly NativeClusterListRange[],
    view: ModelViewUniforms
  ): Promise<void> {
    const b = this._backend;
    if (!this._opaque) {
      await this._addLists([{ arguments: argumentsBuffer, ranges }]);
      return;
    }
    const visible = allocate(
      b,
      this._buffers,
      'visible root cluster lists',
      argumentsBuffer.size,
      GPUBufferUsage.STORAGE
    );
    await this._addLists([{ arguments: visible, ranges }]);
    const layout = await b.bindGroupLayouts.getOrCreate({
      entries: Array.from({ length: 8 }, (_, binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: binding >= 6 ? 'uniform' : binding === 1 ? 'storage' : 'read-only-storage' },
      })),
    });
    const empty = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    const pl = await b.pipelineLayouts.getOrCreate([layout, empty, empty, empty]);
    const module = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'native.rootFrustum',
        stage: 'compute',
        entryPoints: ['filterRoots'],
        code: highLow + rootFrustumCode,
      }),
    });
    try {
      const selection = this._groups[0]!;
      const entries = storageBindings([
        argumentsBuffer,
        visible,
        selection.mappingBuffer,
        this._opaque.bounds,
        this._placements,
        this._projections,
        view.viewSlot.buffer,
        this._epochUniform,
      ]);
      entries[2]!.resource = {
        buffer: selection.mappingBuffer,
        offset: selection.mappingOffset,
        size: selection.mapping.byteLength,
      };
      entries[6]!.resource = { buffer: view.viewSlot.buffer, offset: view.viewSlot.offset, size: 96 };
      const group = await b.createBindGroup({ layout: layout.layout, entries });
      const pipeline = await b.pipelineCompiler.acquireCompute({
        layout: pl,
        compute: { module, entryPoint: 'filterRoots' },
      });
      const width = Math.min(ranges.length, b.device.limits.maxComputeWorkgroupsPerDimension);
      this._rootFrustum = { pipeline, group, width, height: Math.ceil(ranges.length / width) };
    } finally {
      b.shaderCompiler.release(module);
    }
  }

  rootFrustumChanged(cameraChanged: boolean): boolean {
    return (
      this._rootFrustum !== undefined &&
      (cameraChanged ||
        this._cutWords[4] !== this._backend.width ||
        this._cutWords[5] !== this._backend.height)
    );
  }

  private async _addLists(sources: readonly ClusterListSource[]): Promise<void> {
    let total = this._clusterCount;
    for (const source of sources) {
      for (const row of source.ranges) {
        total += row.pageClusterBase[row.pageClusterBase.length - 1]!;
      }
    }
    if (total > this._clusterCapacity) {
      throw new RangeError('Native clusters exceed the admitted raster list capacity.');
    }
    const backend = this._backend;
    const buffers: ManagedBufferBacking[] = [];
    const groups: SelectionGroup[] = [];
    const locations: ComponentLocation[] = [];
    const ranges: GpuBufferAllocation[] = [];
    let globalClusterBase = this._clusterCount;
    let parentBase = this._pageCount;
    try {
      for (const source of sources) {
        const componentCount = source.ranges.length;
        const clusterWords = source.ranges.reduce(
          (count, row) => count + row.pageClusterBase[row.pageClusterBase.length - 1]!,
          0
        );
        // Physical BANK by cluster ordinal, then [cluster base, list base, placement, root cluster count].
        const mapping = new Uint32Array(clusterWords + componentCount * 4);
        mapping.fill(noBank, 0, clusterWords);
        let mappingBuffer: GPUBuffer;
        let mappingOffset = 0;
        if (this._indexPool === undefined) {
          mappingBuffer = allocate(
            backend,
            buffers,
            'cluster banks and selection lists',
            mapping.byteLength,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
          );
        } else {
          const range = this._indexPool.tryAllocate(mapping.byteLength);
          if ('reason' in range) {
            throw new RangeError('Nanite cluster index rejected: ' + range.reason, { cause: range });
          }
          ranges.push(range);
          const binding = this._indexPool.prepareBinding(range, { byteLength: mapping.byteLength });
          mappingBuffer = binding.resource.resource!;
          mappingOffset = binding.offset;
        }
        const parameters = allocate(
          backend,
          buffers,
          'selection list parameters',
          32,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        );
        backend.device.queue.writeBuffer(
          parameters,
          0,
          new Uint32Array([clusterWords, componentCount, this._binCount, globalClusterBase, this._bankStride])
        );
        globalClusterBase += clusterWords;
        const entries = storageBindings([
          parameters,
          source.arguments,
          mappingBuffer,
          this._cullModes,
          this._bins,
          this._indirect,
          this._references,
          this._feedback,
          this._lastSelected,
          this._epochUniform,
        ]);
        entries[2] = {
          binding: 2,
          resource: { buffer: mappingBuffer, offset: mappingOffset, size: mapping.byteLength },
        };
        const bindGroup = await backend.createBindGroup({
          label: 'native sparse cluster list',
          layout: this._listLayout,
          entries,
        });
        const group = { mapping, mappingBuffer, mappingOffset, group: bindGroup, componentCount };
        let firstCluster = 0;
        for (const [slot, { component, listWord, pageClusterBase, rootBank }] of source.ranges.entries()) {
          if (rootBank !== undefined) {
            this._useBank(rootBank);
            mapping.fill(rootBank, firstCluster, firstCluster + pageClusterBase[1]!);
          }
          mapping.set([firstCluster, listWord, component, pageClusterBase[1]!], clusterWords + slot * 4);
          locations.push({
            component,
            firstCluster,
            pageClusterBase,
            group,
            ordinalBase: globalClusterBase - clusterWords + firstCluster,
            parentBase,
          });
          parentBase += pageClusterBase.length - 1;
          firstCluster += pageClusterBase[pageClusterBase.length - 1]!;
        }
        backend.device.queue.writeBuffer(mappingBuffer, mappingOffset, mapping);
        groups.push(group);
      }
    } catch (error) {
      for (const range of ranges) {
        this._indexPool!.free(range);
      }
      for (const buffer of buffers) {
        backend.buffers!.releaseBacking(buffer);
      }
      throw error;
    }
    this._indexRanges.push(...ranges);
    this._clusterCount = total;
    this._pageCount = parentBase;
    this._buffers.push(...buffers);
    for (const location of locations) {
      this._components[location.component] = location;
    }
    this._groups.push(...groups);
  }

  /** Upload local bounds in persistent cluster order as part of page publication. Root cuts have sparse source ordinals. */
  publishPageBoxes(
    component: number,
    page: number,
    boxes: Float32Array<ArrayBuffer> | undefined,
    rootCut?: Uint32Array
  ): void {
    const storage = this._opaque;
    if (!storage || this._modes[component]! > modesPerBank) {
      return;
    }
    const location = this._components[component]!;
    const group = location.parentBase + page;
    if (!boxes) {
      this._hasMissingBoxes = true;
      this._backend.device.queue.writeBuffer(
        storage.bounds,
        storage.parentOffset + group * 32,
        new Float32Array([0, 0, 0, 0, 0, 0, 0, -1])
      );
      return;
    }
    const count = location.pageClusterBase[page + 1]! - location.pageClusterBase[page]!;
    const rows = new Float32Array(count * 8);
    const parent = new Float32Array([
      Infinity,
      Infinity,
      Infinity,
      1,
      -Infinity,
      -Infinity,
      -Infinity,
      component,
    ]);
    const parentWord = storage.parentOffset / 32 + group + 1;
    for (let i = 0; i < count; i++) {
      const src = 8 * (rootCut ? rootCut[3 * i + 2]! : i);
      for (let axis = 0; axis < 3; axis++) {
        const low = boxes[src + axis]!;
        const high = boxes[src + 4 + axis]!;
        rows[8 * i + axis] = low;
        rows[8 * i + 4 + axis] = high;
        parent[axis] = Math.min(parent[axis]!, low);
        parent[4 + axis] = Math.max(parent[4 + axis]!, high);
      }
      rows[i * 8 + 3] = 1;
      rows[i * 8 + 7] = parentWord;
    }
    if (count) {
      const ordinal = location.ordinalBase + location.pageClusterBase[page]!;
      this._backend.device.queue.writeBuffer(storage.bounds, ordinal * 32, rows);
      this._backend.device.queue.writeBuffer(storage.bounds, storage.parentOffset + group * 32, parent);
      if (storage.rangeOffset)
        this._backend.device.queue.writeBuffer(
          storage.bounds,
          storage.rangeOffset + group * 16,
          new Uint32Array([ordinal, count, 1])
        );
    }
  }

  /** A retired page has no candidates and must no longer take part in the parent pass. */
  retirePageBoxes(component: number, page: number): void {
    if (this._opaque && this._modes[component]! <= modesPerBank) {
      const parent = this._components[component]!.parentBase + page;
      this._backend.device.queue.writeBuffer(
        this._opaque.bounds,
        this._opaque.parentOffset + parent * 32,
        inactivePageBounds
      );
      if (this._opaque.rangeOffset)
        this._backend.device.queue.writeBuffer(
          this._opaque.bounds,
          this._opaque.rangeOffset + parent * 16,
          inactivePageBounds,
          0,
          3
        );
    }
  }

  /** Update only the mapped clusters of an installed or retired page before it becomes selectable. */
  setPageBank(component: number, page: number, bank: number): void {
    const { group, firstCluster, pageClusterBase } = this._components[component]!;
    const first = firstCluster + pageClusterBase[page]!;
    const end = firstCluster + pageClusterBase[page + 1]!;
    if (group.mapping[first] === bank) {
      return;
    }
    this._useBank(bank);
    group.mapping.fill(bank, first, end);
    this._backend.device.queue.writeBuffer(
      group.mappingBuffer,
      group.mappingOffset + first * 4,
      group.mapping.buffer,
      first * 4,
      (end - first) * 4
    );
  }

  /** Borrow the exact numeric instance values already used by the indexed path. */
  setPlacement(component: number, placement: RasterPlacement): void {
    let projectionId = this._projectionIds.get(placement.projection);
    if (projectionId === undefined) {
      projectionId = this._projectionIds.size;
      this._projectionIds.set(placement.projection, projectionId);
      this._projectionsUsed.push(placement.projection);
    }
    const word = component * 16;
    this._placementFloats.set(placement.color, word);
    this._placementFloats.set(placement.anchorHigh, word + 4);
    this._placementFloats.set(placement.anchorLow, word + 8);
    this._placementWords[word + 12] = projectionId;
    this._placementWords[word + 13] = Number(placement.blend);
    this._modes[component] = placement.mode + (placement.blend ? modesPerBank : 0);
  }

  uploadPlacements(): void {
    this._backend.device.queue.writeBuffer(this._placements, 0, this._placementBytes);
    this._backend.device.queue.writeBuffer(this._cullModes, 0, this._modes);
  }

  /** Reuse the original per-linear-transform matrices and the original high/low view transaction. */
  prepareView(view: ModelViewUniforms): void {
    view.writeUniforms();
    const count = this._projectionsUsed.length;
    if (this._projectedRevision === view.revision && this._projectedCount === count) {
      return;
    }
    for (let id = 0; id < count; id++) {
      this._projected.set(this._projectionsUsed[id]!.values.mvp, id * 16);
    }
    this._backend.device.queue.writeBuffer(this._projections, 0, this._projected.buffer, 0, count * 64);
    this._projectedRevision = view.revision;
    this._projectedCount = count;
  }

  setColorScale(scale: number): void {
    this._rasterFrame[26] = scale;
    this._rasterFrameDirty = true;
  }

  /** Count and scatter references in the existing geometry pass. Stable accepted frames reuse the current list. */
  encode(encoder: GPUCommandEncoder): void {
    this._cutWords[0] = this._cutEpoch;
    this._cutWords[1] = (this._cutEpoch + 1) >>> 0;
    this._cutWords[2] = (this._opaque?.parentOffset ?? 0) / 16;
    this._cutWords[3] = this._opaque?.parentCount ?? 0;
    this._cutWords[4] = this._backend.width;
    this._cutWords[5] = this._backend.height;
    if (this._rootFrustum) {
      const jitter = this._view!.jitterUv;
      this._cutClipJitter[0] = 2 * (jitter?.[0] ?? 0);
      this._cutClipJitter[1] = -2 * (jitter?.[1] ?? 0);
    }
    this._backend.device.queue.writeBuffer(this._epochUniform, 0, this._cutWords);
    encoder.clearBuffer(this._bins);
    encoder.clearBuffer(this._feedback);
    const pass = encoder.beginComputePass({
      label: scenePassDefinitions.nativeGeometrySelect.label + ' cluster list',
    });
    if (this._rootFrustum) {
      pass.setPipeline(this._rootFrustum.pipeline.pipeline!);
      pass.setBindGroup(0, this._rootFrustum.group);
      pass.dispatchWorkgroups(this._rootFrustum.width, this._rootFrustum.height);
    }
    pass.setPipeline(this._listPipelines[0]!.pipeline!);
    this._dispatchSelections(pass);
    pass.setPipeline(this._listPipelines[1]!.pipeline!);
    pass.setBindGroup(0, this._groups[0]!.group);
    pass.dispatchWorkgroups(Math.ceil(this._binCount / lanesPerGroup));
    pass.setPipeline(this._listPipelines[2]!.pipeline!);
    this._dispatchSelections(pass);
    const opaque = this._opaque;
    if (opaque?.rangeOffset && !this._hasMissingBoxes) {
      const pipeline = opaque.stage.parentCutPipeline;
      opaque.cutParents ??= this._backend.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: storageBindings([opaque.bounds, this._lastSelected, this._epochUniform]),
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, opaque.cutParents);
      pass.dispatchWorkgroups(Math.ceil(opaque.parentCount / lanesPerGroup));
    }
    pass.end();
    this._cutEncoded = true;
    this.encodes++;
  }

  settle(submitted: boolean): void {
    if (submitted) {
      if (
        this._filteredFrame &&
        this._opaque!.stage.pyramidSerial === this._backend.frameSubmissionSerial &&
        (this._historyViewRevision !== this._projectedRevision || this._historyView[19] === 0)
      ) {
        const opaque = this._opaque!;
        this._view!.packOcclusionView(this._historyView);
        this._historyView[19] = 1;
        this._backend.device.queue.writeBuffer(
          this._projections,
          opaque.previousView.offset!,
          this._historyView
        );
        this._backend.device.queue.writeBuffer(
          this._projections,
          opaque.previousMatrices.offset!,
          this._projected.buffer,
          0,
          this._projectedCount * 64
        );
        this._historyViewRevision = this._projectedRevision;
      }
      if (this._cutEncoded || this._filteredFrame) {
        this._acceptedVisibility = this._filteredFrame;
      }
      if (this._cutEncoded) {
        this._cutEpoch = this._cutWords[1]!;
      }
      if (this._surfaceEncoded) {
        this._lastSurfaceSerial = this._backend.frameSubmissionSerial;
        this._lastSurfaceFiltered = this._filteredFrame;
        this._lastSurfaceHistory = this._surfaceHistory;
      }
    }
    this._cutEncoded = false;
    this._surfaceEncoded = false;
    this._filteredFrame = false;
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: NaniteSurfacePhase = 'all'
  ): void {
    if (phase === 'post' && !this._opaqueBanks.size) {
      return;
    }
    if (!this._surfaceEncoded) {
      this._prepareSurfaceFrame(temporal);
    }
    const bundles =
      phase === 'all' || !this._opaqueBanks.size
        ? this._bundles
        : phase === 'post'
          ? this._postBundles
          : this._visibleBundles;
    pass.executeBundles(bundles[temporal !== undefined ? 2 : colorFormat === 'rgba16float' ? 1 : 0]!);
    if (phase === 'post') {
      this._filteredFrame = true;
    }
    this._surfaceEncoded = true;
  }

  private _prepareSurfaceFrame(temporal: TemporalGeometry | undefined): void {
    const frame = this._rasterFrame;
    this._surfaceHistory = temporal?.history.id ?? -1;
    if (temporal !== undefined) {
      const history = temporal.history;
      const valid =
        history.valid &&
        this._lastSurfaceHistory === history.id &&
        this._lastSurfaceSerial === this._backend.frameSubmissionSerial;
      if (valid) {
        const previous = history.previousRelativeViewProjection;
        this._preparePreviousProjections(previous);
        frame.set(previous, 0);
        frame.set(history.previousCameraHigh, 16);
        frame.set(history.previousCameraLow, 20);
      }
      frame[24] = history.currentJitter[0]!;
      frame[25] = history.currentJitter[1]!;
      frame[27] = valid ? (this._cutEncoded ? 2 : 1) : 0;
    }
    if (temporal !== undefined || this._rasterFrameDirty) {
      this._backend.device.queue.writeBuffer(this._rasterUniform, 0, frame);
      this._rasterFrameDirty = false;
    }
  }

  maskGlass(pass: GPUComputePassEncoder, stage: OcclusionPass, bound: Float32Array<ArrayBuffer>): void {
    if (this._glassBanks.size && this._occlusion) {
      stage.mask(pass, this._indirect, this._occlusion, bound);
      this._maskedGlass = true;
    }
  }

  recordDrawNumbers(pass: GPUComputePassEncoder, stats: NaniteDrawStatistics): void {
    stats.count(
      pass,
      (this._drawCounter ??= {}),
      this._bins,
      this._indirect,
      this._references,
      this._filteredFrame ? this._opaque!.indirect : this._indirect,
      this._filteredFrame ? this._opaque!.references : this._references,
      this._maskedGlass ? this._occlusion!.args : this._indirect,
      this._bankStride,
      this._binCount
    );
  }
  get glassBankGroups(): number {
    return this._glassBanks.size;
  }

  encodeGlass(pass: GPURenderPassEncoder, stage: NativeGlassOit): void {
    if (this._glassBanks.size !== 0) {
      stage.drawClusters(pass, this);
    }
  }

  encodePick(
    pick: import('../picking/PickPass.js').PickDraws,
    resolve: (
      bank: number,
      placement: number,
      index: number,
      vertex: number
    ) => Promise<import('../../../shared/data/ScenePick.js').ScenePickResult>
  ): void {
    // settle() clears the active filter flag. A paused click replays the last submitted surface.
    if (pick.paused && this._lastSurfaceSerial !== this._backend.frameSubmissionSerial) return;
    const filtered = pick.paused ? this._lastSurfaceFiltered : this._filteredFrame;
    const pass = pick.pass;
    pass.setBindGroup(1, this._view!.command.record.bindGroup!);
    pass.setBindGroup(2, this._rasterFrameGroup);
    for (const [bank, groups] of this._pickBanks) {
      pick.clusterToken((placement, index, vertex) => resolve(bank, placement, index, vertex));
      const bins = (group: GPUBindGroup, args: GPUBuffer, start: number) => {
        pass.setBindGroup(0, group);
        for (let mode = 0; mode < modesPerBank; mode++) {
          pass.setPipeline(pick.owner.pipeline('cluster', mode, this._surfacePipelines[mode]!.pipeline!));
          for (let band = 0; band < bandsPerMode; band++)
            pass.drawIndirect(
              args,
              (bank * this._bankStride + start + mode * bandsPerMode + band) * indirectRecordBytes
            );
        }
      };
      if (filtered && groups.visible) {
        bins(groups.visible, this._opaque!.indirect, 0);
        bins(groups.visible, this._opaque!.indirect, this._binCount);
      } else bins(groups.base, this._indirect, 0);
      if (this._glassBanks.has(bank))
        bins(groups.base, this._maskedGlass ? this._occlusion!.args : this._indirect, binsPerBank);
    }
  }

  // Indirect arguments change on the GPU. The recording only changes when another BANK is bound.
  recordGlass(pass: GPURenderBundleEncoder, stage: NativeGlassOit): void {
    for (const [bank, group] of this._glassBanks) {
      pass.setBindGroup(0, group);
      pass.setBindGroup(1, this._view!.command.record.bindGroup!);
      pass.setBindGroup(2, this._rasterFrameGroup);
      for (let mode = 0; mode < modesPerBank; mode++) {
        stage.bindClusters(pass, mode);
        const first = bank * this._bankStride + binsPerBank + mode * bandsPerMode;
        for (let band = 0; band < bandsPerMode; band++) {
          pass.drawIndirect(
            this._maskedGlass ? this._occlusion!.args : this._indirect,
            (first + band) * indirectRecordBytes
          );
        }
      }
    }
  }

  /** Fixed instance rotations and scales share the last accepted camera projection. */
  private _preparePreviousProjections(previous: Matrix4): void {
    const count = this._projectionsUsed.length;
    if (this._previousProjectionCount === count && Matrix4.equals(previous, this._lastPreviousView)) {
      return;
    }
    this._previousViewElements.set(previous);
    for (let index = 0; index < count; index++) {
      writeModelProjection(
        this._previousViewElements,
        this._projectionsUsed[index]!.linear,
        this._historyProduct
      );
      this._previousProjected.set(this._historyProduct, index * 16);
    }
    this._backend.device.queue.writeBuffer(
      this._previousProjections,
      0,
      this._previousProjected.buffer,
      0,
      count * 64
    );
    Matrix4.clone(previous, this._lastPreviousView);
    this._previousProjectionCount = count;
  }

  get drawCount(): number {
    return this._mappedBanks.size * this._bankStride;
  }

  borrowOutputs(): readonly { readonly arguments: GPUBuffer; readonly fineClusters: true }[] {
    return [{ arguments: this._feedback, fineClusters: true }];
  }

  /** Cold diagnostic loans used to compare actual selected/drawn cluster identities at matched fixed poses. */
  borrowRasterAudit() {
    return {
      components: this._components,
      references: this._references,
      bins: this._bins,
      indirect: this._indirect,
      binCount: this._binCount,
    };
  }

  destroy(): void {
    if (this._rootFrustum) this._backend.pipelineCompiler.release(this._rootFrustum.pipeline);
    this._pickBanks.clear();
    this._glassBanks.clear();
    this._opaqueBanks.clear();
    this._postBundles.length = 0;
    this._visibleBundles.length = 0;
    this._bundles.length = 0;
    for (const range of this._indexRanges) {
      this._indexPool!.free(range);
    }
    for (const pipeline of this._listPipelines) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    for (const pipeline of this._surfacePipelines) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    for (const buffer of this._buffers) {
      this._backend.buffers!.releaseBacking(buffer);
    }
  }

  private _dispatchSelections(pass: GPUComputePassEncoder): void {
    for (const group of this._groups) {
      pass.setBindGroup(0, group.group);
      pass.dispatchWorkgroups(Math.ceil(group.componentCount / placementsPerGroup));
    }
  }
}

function storageBindings(buffers: readonly GPUBuffer[]): GPUBindGroupEntry[] {
  return buffers.map((buffer, binding) => ({ binding, resource: { buffer } }));
}

function allocate(
  backend: WebGPUBackend,
  buffers: ManagedBufferBacking[],
  label: string,
  size: number,
  usage: GPUBufferUsageFlags
): GPUBuffer {
  const backing = backend.buffers!.tryCreateBacking({ label: 'native cluster ' + label, size, usage });
  if ('reason' in backing) {
    throw new RangeError('Cluster raster backing rejected: ' + backing.reason, { cause: backing });
  }
  buffers.push(backing);
  return backing.resource.resource!;
}
