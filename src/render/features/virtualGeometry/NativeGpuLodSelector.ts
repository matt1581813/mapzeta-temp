import type { Matrix4 } from '@cesium/core';
import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { ManagedBufferBacking } from '../../gpu/buffers/GpuBufferManager.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { Camera } from '../../scene/Camera.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import { NativeLodState } from './NativeLodState.js';
import type { NativeLodOptions } from './NativeLodState.js';
import { prepareNativeGpuLod, writeNativeGpuLodReadiness } from './prepareNativeGpuLod.js';
import type { NativeGpuLodData } from './prepareNativeGpuLod.js';
import { NativeCutTransaction } from './NativeCutTransaction.js';
import { scenePassDefinitions } from '../../pipeline/scenePassDefinitions.js';
import code from './shaders/nativeGpuLodSelect.wgsl';
import selectionCode from './shaders/nativeGpuLodSelection.wgsl';

/** Single-component correctness prototype. The caller retains the complete bounded geometry-address lease. */
export class NativeGpuLodSelector {
  readonly indirectBuffer: GPUBuffer;
  readonly maskBuffer: GPUBuffer;
  selectionEncodes = 0;
  private readonly _viewWords = new Float32Array(48);
  private readonly _viewIntegers = new Uint32Array(this._viewWords.buffer);
  private readonly _readyWords: Uint32Array;
  private readonly _transaction = new NativeCutTransaction();
  private _draws: IndexedDraw[] | undefined;
  private _destroyed = false;
  private _needsSelection = false;
  private _readyDirty = true;
  private _hasHistory = false;
  private _configRevision = 0;
  private _revision = 0;
  private _view = -1;
  private _projection = -1;
  private _height = -1;
  private _residency = -1;
  private _config = -1;
  private _pendingView = -1;
  private _pendingProjection = -1;
  private _pendingHeight = -1;
  private _pendingResidency = -1;
  private _pendingConfig = -1;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _source: NativeLodState,
    readonly data: NativeGpuLodData,
    private readonly _buffers: ManagedBufferBacking[],
    private readonly _module: ShaderModuleHandle,
    private readonly _pipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _group: GPUBindGroup
  ) {
    this._readyWords = new Uint32Array(data.readinessWords);
    this.maskBuffer = _buffers[3]!.resource.resource!;
    this.indirectBuffer = _buffers[4]!.resource.resource!;
  }

  /** Prepare real metadata, managed buffers and native WGSL. No frame loop, queue submission or readback is created.
   * @param firstIndices Physical per-cluster index offsets from the caller's retained address mapping.
   */
  static async create(
    backend: WebGPUBackend,
    directory: NativeLodDirectory,
    matrix: Matrix4,
    firstIndices?: Uint32Array,
    options: NativeLodOptions = {}
  ): Promise<NativeGpuLodSelector> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('GPU native selection requires the existing buffer manager.');
    }
    const source = new NativeLodState(directory, matrix, options);
    const data = prepareNativeGpuLod(directory, source.borrowPreparedData(), firstIndices);
    if (firstIndices !== undefined && firstIndices.length !== data.clusters) {
      throw new RangeError('GPU selection requires one retained physical index offset per admitted cluster.');
    }
    const buffers: ManagedBufferBacking[] = [];
    let module: ShaderModuleHandle | undefined;
    let pipeline: PipelineHandle<GPUComputePipeline> | undefined;
    try {
      for (const [label, size, usage] of [
        ['view', 192, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST],
        ['metadata', data.words.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST],
        ['readiness', data.readinessWords * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST],
        ['masks', (data.clusters * 4 + data.pages + 2) * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC],
        [
          'indirect',
          data.clusters * 20,
          GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
        ],
      ] as const) {
        if (
          (usage & GPUBufferUsage.STORAGE) !== 0 &&
          size > backend.device.limits.maxStorageBufferBindingSize
        ) {
          throw new RangeError('Admitted component metadata exceeds this device storage window.');
        }
        const backing = manager.tryCreateBacking({ label: 'native GPU LOD ' + label, size, usage });
        if ('reason' in backing) {
          throw new RangeError('Native GPU LOD backing rejected: ' + backing.reason, { cause: backing });
        }
        buffers.push(backing);
      }
      backend.device.queue.writeBuffer(
        buffers[1]!.resource.resource!,
        0,
        data.words as GPUAllowSharedBufferSource
      );
      module = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'nativeLod.select',
          stage: 'compute',
          entryPoints: ['main'],
          code: selectionCode + '\n' + code,
        }),
      });
      const groupLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [0, 1, 2, 3, 4].map((binding) => ({
          binding,
          visibility: 4,
          buffer: { type: binding === 0 ? 'uniform' : binding < 3 ? 'read-only-storage' : 'storage' },
        })),
      });
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const layout = await backend.pipelineLayouts.getOrCreate([groupLayout, empty, empty, empty]);
      pipeline = await backend.pipelineCompiler.acquireCompute({
        layout,
        compute: { module, entryPoint: 'main' },
      });
      const group = await backend.createBindGroup({
        label: 'native GPU LOD',
        layout: groupLayout.layout,
        entries: buffers.map((buffer, binding) => ({
          binding,
          resource: { buffer: buffer.resource.resource! },
        })),
      });
      return new NativeGpuLodSelector(backend, source, data, buffers, module, pipeline, group);
    } catch (error) {
      if (pipeline !== undefined) {
        backend.pipelineCompiler.release(pipeline);
      }
      if (module !== undefined) {
        backend.shaderCompiler.release(module);
      }
      for (const buffer of buffers) {
        manager.releaseBacking(buffer);
      }
      throw error;
    }
  }

  /** Resource-owner event only. Geometry must already be installed and held before publishing ready=true. */
  setPageReady(page: number, ready: boolean): void {
    const revision = this._source.residencyRevision;
    this._source.setPageReady(page, ready);
    this._readyDirty ||= revision !== this._source.residencyRevision;
  }

  configure(options: NativeLodOptions): void {
    const pixels = this._source.maximumPixelsPerEdge;
    const hysteresis = this._source.hysteresis;
    this._source.configure(options);
    if (pixels !== this._source.maximumPixelsPerEdge || hysteresis !== this._source.hysteresis) {
      this._configRevision++;
    }
  }

  /** Cold attachment to the existing model program. The primitive and retained geometry outlive these borrowed packets. */
  createDraws(base: IndexedDraw): readonly IndexedDraw[] {
    const draws: IndexedDraw[] = [];
    for (let c = 0; c < this.data.clusters; c++) {
      draws.push({ ...base, indexCount: 0, indirect: { buffer: this.indirectBuffer, offset: c * 20 } });
    }
    draws[0]!.bundleRange = draws;
    this._draws = draws;
    return draws;
  }

  /** Borrow current authority; upload only camera/configuration/readiness changes. No CPU hierarchy/cluster selection occurs. */
  prepareFrame(camera: Camera, physicalHeight: number): void {
    this._settle();
    const view = camera.frameView;
    this._needsSelection =
      this._view !== view.viewRevision ||
      this._projection !== view.projectionRevision ||
      this._height !== physicalHeight ||
      this._residency !== this._source.residencyRevision ||
      this._config !== this._configRevision;
    if (!this._needsSelection) {
      return;
    }
    const words = this._viewWords;
    const ints = this._viewIntegers;
    words.set(view.positionHigh, 0);
    words.set(view.positionLow, 4);
    words[8] = camera.directionWC.x;
    words[9] = camera.directionWC.y;
    words[10] = camera.directionWC.z;
    words[11] = camera.frustum.near;
    words[12] = (0.5 * Math.abs(view.projection[5]!) * physicalHeight) / this._source.maximumPixelsPerEdge;
    words[13] = this._source.hysteresis;
    words[14] = Number(view.depthConvention === 'reverse-z-finite-orthographic');
    words[15] = Number(this._hasHistory);
    ints[16] = this._transaction.activeSlot;
    ints[17] = 1 - this._transaction.activeSlot;
    ints[18] = this.data.nodes;
    ints[19] = this.data.clusters;
    ints[20] = this.data.pages;
    ints[21] = this.data.levels;
    ints[22] = this.data.roots;
    ints[23] = 0;
    const volume = camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
    for (let plane = 0; plane < 6; plane++) {
      const p = volume.planes[plane]!;
      const out = 24 + plane * 4;
      words[out] = p.x;
      words[out + 1] = p.y;
      words[out + 2] = p.z;
      words[out + 3] = p.x * view.positionWC.x + p.y * view.positionWC.y + p.z * view.positionWC.z + p.w;
    }
    this._backend.device.queue.writeBuffer(this._buffers[0]!.resource.resource!, 0, words);
    if (this._readyDirty) {
      writeNativeGpuLodReadiness(this.data, this._readyWords);
      this._backend.device.queue.writeBuffer(this._buffers[2]!.resource.resource!, 0, this._readyWords);
      this._readyDirty = false;
    }
    this._pendingView = view.viewRevision;
    this._pendingProjection = view.projectionRevision;
    this._pendingHeight = physicalHeight;
    this._pendingResidency = this._source.residencyRevision;
    this._pendingConfig = this._configRevision;
  }

  /** Encode before the original opaque pass using its existing frame encoder; this method never submits or waits. */
  encode(encoder: GPUCommandEncoder): void {
    if (!this._needsSelection) {
      return;
    }
    this._transaction.stage(++this._revision, this._backend.frameSubmissionSerial);
    const pass = encoder.beginComputePass({ label: scenePassDefinitions.nativeGeometrySelect.label });
    pass.setPipeline(this._pipeline.pipeline!);
    pass.setBindGroup(0, this._group);
    pass.dispatchWorkgroups(1);
    pass.end();
    this.selectionEncodes++;
    this._needsSelection = false;
  }

  /** Explicit diagnostics after a closed frame. GPU readback remains the caller's bounded diagnostic operation. */
  inspect() {
    this._settle();
    return {
      activeSlot: this._transaction.activeSlot,
      pending: this._transaction.pending,
      hasHistory: this._hasHistory,
      selectionEncodes: this.selectionEncodes,
      cpuSelectionPasses: this._source.selectionPasses,
      maskWords: this.data.clusters * 4 + this.data.pages + 2,
      argumentWords: this.data.clusters * 5,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._settle();
    this._destroyed = true;
    this._draws?.splice(0);
    this._backend.pipelineCompiler.release(this._pipeline);
    this._backend.shaderCompiler.release(this._module);
    for (const buffer of this._buffers) {
      this._backend.buffers!.releaseBacking(buffer);
    }
  }

  /** @private Queue acceptance, not observer success, commits the next history mask and its input revisions. */
  private _settle(): void {
    if (this._transaction.settle(this._backend.frameSubmissionSerial)) {
      this._view = this._pendingView;
      this._projection = this._pendingProjection;
      this._height = this._pendingHeight;
      this._residency = this._pendingResidency;
      this._config = this._pendingConfig;
      this._hasHistory = true;
    }
  }
}
