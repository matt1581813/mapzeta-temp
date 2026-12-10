import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../gpu/buffers/GpuBufferManager.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import { scenePassDefinitions } from '../../pipeline/scenePassDefinitions.js';
import type { Camera } from '../../scene/Camera.js';
import { NativeCutTransaction } from './NativeCutTransaction.js';
import type { NativeLodOptions } from './NativeLodState.js';
import { writeNativeGpuLodReadiness } from './prepareNativeGpuLod.js';
import { prepareNativeGpuLodBatch } from './prepareNativeGpuLodBatch.js';
import type {
  NativeGpuLodBatchEntry,
  NativeGpuLodBatchComponentData,
  NativeGpuLodBatchBankData,
  NativeGpuLodBatchPreparation,
  NativeGpuLodOutput,
} from './prepareNativeGpuLodBatch.js';
import selectionCode from './shaders/nativeGpuLodSelection.wgsl';
import batchCode from './shaders/nativeGpuLodBatch.wgsl';

interface Component {
  readonly prepared: NativeGpuLodBatchComponentData;
  readonly transaction: NativeCutTransaction;
  draws: IndexedDraw[] | undefined;
  configRevision: number;
  view: number;
  projection: number;
  height: number;
  residency: number;
  config: number;
  pendingView: number;
  pendingProjection: number;
  pendingHeight: number;
  pendingResidency: number;
  pendingConfig: number;
  encodes: number;
  retired: boolean;
}
interface Bank {
  readonly prepared: NativeGpuLodBatchBankData;
  readonly buffers: readonly ManagedBufferBacking[];
  readonly group: GPUBindGroup;
  readonly rootCoverage: GPUBindGroup | undefined;
  activeCount: number;
  dirtyEndWord: number;
}

/** The collection retains one native pipeline for every selection batch on its Scene device. */
export interface NativeGpuLodProgram {
  readonly output: NativeGpuLodOutput;
  readonly groupLayout: GPUBindGroupLayout;
  readonly rootCoverageLayout?: GPUBindGroupLayout;
  readonly pipeline: PipelineHandle<GPUComputePipeline>;
  destroy(): void;
}

/** Borrow one tile's authored root list. Ranges follow logical LOD component order. */
export interface NativeGpuRootCoverage {
  readonly lists: GPUBuffer;
  readonly ranges: readonly { readonly word: number; readonly count: number }[];
}

const emptyClusterList = new Uint32Array(1);
const acceptedCut = new Uint32Array([1]);

/** Fixed-membership GPU selection owner. Geometry and the original Scene submit remain owned by the caller. */
export class NativeGpuLodBatch {
  selectionPasses = 0;
  selectionWorkgroups = 0;
  viewUploads = 0;
  stateUploads = 0;
  private readonly _viewWords = new Float32Array(48);
  private _view = -1;
  private _projection = -1;
  private _height = -1;
  private _dirty = true;
  private _pending = false;
  private _needsEncode = false;
  private _destroyed = false;
  private _revision = 0;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _components: readonly Component[],
    private readonly _banks: readonly Bank[],
    private readonly _buffers: readonly ManagedBufferBacking[],
    private readonly _program: NativeGpuLodProgram,
    private readonly _ownsProgram: boolean
  ) {}

  /** Admit logical components once; physical storage and dispatch windows follow the granted device limits. */
  static async create(
    backend: WebGPUBackend,
    entries: readonly NativeGpuLodBatchEntry[],
    sharedProgram?: NativeGpuLodProgram,
    rootCoverage?: NativeGpuRootCoverage,
    preparedHandoff?: NativeGpuLodBatchPreparation
  ): Promise<NativeGpuLodBatch> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('GPU native selection requires the existing buffer manager.');
    }
    const output = sharedProgram?.output ?? 'indexed';
    const prepared = preparedHandoff ?? prepareNativeGpuLodBatch(entries, backend.device.limits, output);
    const buffers: ManagedBufferBacking[] = [];
    const program = sharedProgram ?? (await this.prepareProgram(backend));
    try {
      if ((program.rootCoverageLayout !== undefined) !== (rootCoverage !== undefined)) {
        throw new TypeError('Native root replacement requires both the coverage program and its root lists.');
      }
      const view = manager.tryCreateBacking({
        label: 'native GPU LOD batch view',
        size: 192,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      if ('reason' in view) {
        throw new RangeError('Native GPU LOD view rejected: ' + view.reason, { cause: view });
      }
      buffers.push(view);
      const banks: Bank[] = [];
      for (const data of prepared.banks) {
        const bankBuffers: ManagedBufferBacking[] = [];
        for (const [label, size, usage] of [
          ['metadata', data.metadata.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST],
          ['states', data.states.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST],
          [
            'masks',
            data.maskWords * 4,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | (rootCoverage ? GPUBufferUsage.COPY_DST : 0),
          ],
          [
            'indirect',
            data.argumentWords * 4,
            GPUBufferUsage.STORAGE |
              GPUBufferUsage.COPY_SRC |
              (rootCoverage ? GPUBufferUsage.COPY_DST : 0) |
              (output === 'indexed' ? GPUBufferUsage.INDIRECT : 0),
          ],
        ] as const) {
          const buffer = manager.tryCreateBacking({ label: 'native GPU LOD batch ' + label, size, usage });
          if ('reason' in buffer) {
            throw new RangeError('Native GPU LOD batch backing rejected: ' + buffer.reason, {
              cause: buffer,
            });
          }
          buffers.push(buffer);
          bankBuffers.push(buffer);
        }
        backend.device.queue.writeBuffer(
          bankBuffers[0]!.resource.resource!,
          0,
          data.metadata as GPUAllowSharedBufferSource
        );
        // First preparation includes the initial readiness bytes, even for components whose owner published no events.
        const group = await backend.createBindGroup({
          label: 'native GPU LOD batch',
          layout: program.groupLayout,
          entries: [view, ...bankBuffers].map((buffer, binding) => ({
            binding,
            resource: { buffer: buffer.resource.resource! },
          })),
        });
        let coverage: GPUBindGroup | undefined;
        if (rootCoverage !== undefined) {
          const ranges = new Uint32Array(data.components.length * 2);
          for (const [local, component] of data.components.entries()) {
            const { word, count } = rootCoverage.ranges[component]!;
            ranges[local * 2] = word;
            ranges[local * 2 + 1] = count;
          }
          const table = manager.tryCreateBacking({
            label: 'native GPU LOD authored root ranges',
            size: ranges.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          if ('reason' in table) {
            throw new RangeError('Native GPU LOD root ranges rejected: ' + table.reason, { cause: table });
          }
          buffers.push(table);
          backend.device.queue.writeBuffer(table.resource.resource!, 0, ranges);
          coverage = await backend.createBindGroup({
            label: 'native GPU LOD root coverage',
            layout: program.rootCoverageLayout!,
            entries: [table.resource.resource!, rootCoverage.lists].map((buffer, binding) => ({
              binding,
              resource: { buffer },
            })),
          });
        }
        banks.push({
          prepared: data,
          buffers: bankBuffers,
          group,
          rootCoverage: coverage,
          activeCount: 0,
          dirtyEndWord: data.states.length,
        });
      }
      const components = prepared.components.map((data): Component => ({
        prepared: data,
        transaction: new NativeCutTransaction(),
        draws: undefined,
        configRevision: 0,
        view: -1,
        projection: -1,
        height: -1,
        residency: -1,
        config: -1,
        pendingView: -1,
        pendingProjection: -1,
        pendingHeight: -1,
        pendingResidency: -1,
        pendingConfig: -1,
        encodes: 0,
        retired: false,
      }));
      return new NativeGpuLodBatch(backend, components, banks, buffers, program, sharedProgram === undefined);
    } catch (error) {
      if (sharedProgram === undefined) {
        program.destroy();
      }
      for (const buffer of buffers) {
        manager.releaseBacking(buffer);
      }
      throw error;
    }
  }

  /** Start native compilation while the Resource Worker fills the first root packets. */
  static async prepareProgram(
    backend: WebGPUBackend,
    output: NativeGpuLodOutput = 'indexed',
    includeResidentDemand = false,
    replaceRoot = false
  ): Promise<NativeGpuLodProgram> {
    let module: ShaderModuleHandle | undefined;
    try {
      module = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'nativeLod.batch',
          stage: 'compute',
          entryPoints: [
            'main',
            'selectClusterList',
            'selectClusterListWithResidency',
            'selectClusterListReplacingRoot',
          ],
          code: selectionCode + '\n' + batchCode,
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
      const coverageLayout = replaceRoot
        ? await backend.bindGroupLayouts.getOrCreate({
            entries: [
              { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
              { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
            ],
          })
        : undefined;
      const layout = await backend.pipelineLayouts.getOrCreate([
        groupLayout,
        coverageLayout ?? empty,
        empty,
        empty,
      ]);
      const entryPoint =
        output === 'indexed'
          ? 'main'
          : replaceRoot
            ? 'selectClusterListReplacingRoot'
            : includeResidentDemand
              ? 'selectClusterListWithResidency'
              : 'selectClusterList';
      const pipeline = await backend.pipelineCompiler.acquireCompute({
        layout,
        compute: { module, entryPoint },
      });
      return {
        output,
        groupLayout: groupLayout.layout,
        ...(coverageLayout === undefined ? {} : { rootCoverageLayout: coverageLayout.layout }),
        pipeline,
        destroy() {
          backend.pipelineCompiler.release(pipeline);
          backend.shaderCompiler.release(module!);
        },
      };
    } catch (error) {
      if (module !== undefined) {
        backend.shaderCompiler.release(module);
      }
      throw error;
    }
  }

  get output(): NativeGpuLodOutput {
    return this._program.output;
  }

  /** Initialize the authored-root replacement's history from its last accepted CPU cut. */
  seedCut(component: number, selected: Uint8Array): void {
    const item = this._components[component]!.prepared;
    const masks = this._banks[item.bank]!.buffers[2]!.resource.resource!;
    const queue = this._backend.device.queue;
    queue.writeBuffer(masks, item.maskWord * 4, new Uint32Array(selected));
    queue.writeBuffer(masks, (item.maskWord + selected.length * 4) * 4, acceptedCut);
  }

  /** A departed root replacement stops writing coverage and yields an empty list before its page addresses return. */
  retireRootReplacement(component: number): void {
    const item = this._components[component]!;
    const { argumentWord, bank } = item.prepared;
    item.retired = true;
    this._dirty = true;
    this._backend.device.queue.writeBuffer(
      this._banks[bank]!.buffers[3]!.resource.resource!,
      argumentWord * 4,
      emptyClusterList
    );
  }

  /** Resource-owner event. Installed geometry must remain held while its page is ready. */
  setPageReady(component: number, page: number, ready: boolean): void {
    const item = this._components[component]!;
    const prepared = item.prepared;
    const revision = prepared.source.residencyRevision;
    prepared.source.setPageReady(page, ready);
    if (revision === prepared.source.residencyRevision) {
      return;
    }
    writeNativeGpuLodReadiness(prepared.data, prepared.readyView);
    const bank = this._banks[prepared.bank]!;
    bank.dirtyEndWord = Math.max(bank.dirtyEndWord, prepared.readyWord + prepared.readyView.length);
    this._dirty = true;
  }

  configure(component: number, options: NativeLodOptions): void {
    const item = this._components[component]!;
    const source = item.prepared.source;
    const pixels = source.maximumPixelsPerEdge;
    const hysteresis = source.hysteresis;
    source.configure(options);
    if (pixels !== source.maximumPixelsPerEdge || hysteresis !== source.hysteresis) {
      item.configRevision++;
      this._dirty = true;
    }
  }

  /** Installation event: update only this page's physical index addresses before exposing readiness. */
  setPageAddress(component: number, page: number, indexBase: number): void {
    const prepared = this._components[component]!.prepared;
    const source = prepared.data.source;
    const bank = this._banks[prepared.bank]!;
    const first = source.pageClusterBase[page]!;
    const end = source.pageClusterBase[page + 1]!;
    const metadataBase = bank.prepared.states[prepared.recordWord]!;
    const clusterBase = prepared.data.words[6]!;
    const logicalBase = source.indices[first]!;
    for (let cluster = first; cluster < end; cluster++) {
      const offset = clusterBase + cluster * 12 + 8;
      bank.prepared.metadata[metadataBase + offset] = indexBase + source.indices[cluster]! - logicalBase;
    }
    this._backend.device.queue.writeBuffer(
      bank.buffers[0]!.resource.resource!,
      (metadataBase + clusterBase + first * 12) * 4,
      bank.prepared.metadata.buffer as ArrayBuffer,
      (metadataBase + clusterBase + first * 12) * 4,
      (end - first) * 48
    );
    this._components[component]!.configRevision++;
    this._dirty = true;
  }

  /** Cold borrow for the collection's GPU compactor and bounded asynchronous request feedback. */
  borrowStorage() {
    return {
      components: this._components.map((item) => item.prepared),
      banks: this._banks.map((bank) => ({
        components: bank.prepared.components,
        masks: bank.buffers[2]!.resource.resource!,
        requestWord: bank.prepared.requestWord,
        requestWords: bank.prepared.maskWords - bank.prepared.requestWord,
        arguments: bank.buffers[3]!.resource.resource!,
      })),
    };
  }

  /** Whether the next Scene encoder must also rebuild its compact indexed commands. */
  get needsEncode(): boolean {
    return this._needsEncode;
  }

  /** Cold attachment. Per-cluster bases preserve actual geometry BANK bindings; indirect records contain local firstIndex. */
  createDraws(component: number, bases: IndexedDraw | readonly IndexedDraw[]): readonly IndexedDraw[] {
    if (this.output !== 'indexed') {
      throw new TypeError('Indexed draw packets require indexed GPU LOD output.');
    }
    const item = this._components[component]!;
    const prepared = item.prepared;
    const separate = Array.isArray(bases);
    if (separate && bases.length !== prepared.data.clusters) {
      throw new RangeError('GPU LOD batch requires one base packet per cluster or one shared geometry base.');
    }
    const buffer = this._banks[prepared.bank]!.buffers[3]!.resource.resource!;
    const draws: IndexedDraw[] = [];
    for (let c = 0; c < prepared.data.clusters; c++) {
      const base = separate ? bases[c]! : (bases as IndexedDraw);
      draws.push({
        ...base,
        indexCount: 0,
        indirect: { buffer, offset: (prepared.argumentWord + c * 5) * 4 },
      });
    }
    draws[0]!.bundleRange = draws;
    // These recorded commands are fixed; selection only changes GPU argument contents.
    draws[0]!.bundleRevision = { value: 0 };
    item.draws = draws;
    return draws;
  }

  /** Shared camera/planes and active-ID prefix; stable new frames do not upload or dispatch. */
  prepareFrame(camera: Camera, physicalHeight: number): void {
    this._settle();
    const view = camera.frameView;
    const viewChanged =
      this._view !== view.viewRevision ||
      this._projection !== view.projectionRevision ||
      this._height !== physicalHeight;
    if (!viewChanged && !this._dirty) {
      // A prepared but unencoded frame still needs its selection; only encode consumes it.
      return;
    }
    if (viewChanged) {
      const words = this._viewWords;
      words.set(view.positionHigh, 0);
      words.set(view.positionLow, 4);
      words[8] = camera.directionWC.x;
      words[9] = camera.directionWC.y;
      words[10] = camera.directionWC.z;
      words[11] = camera.frustum.near;
      words[14] = Number(view.depthConvention === 'reverse-z-finite-orthographic');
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
      this.viewUploads++;
      this._view = view.viewRevision;
      this._projection = view.projectionRevision;
      this._height = physicalHeight;
    }
    for (const bank of this._banks) {
      bank.activeCount = 0;
    }
    for (const item of this._components) {
      const prepared = item.prepared;
      if (
        item.retired ||
        (item.view === view.viewRevision &&
          item.projection === view.projectionRevision &&
          item.height === physicalHeight &&
          item.residency === prepared.source.residencyRevision &&
          item.config === item.configRevision)
      ) {
        continue;
      }
      const bank = this._banks[prepared.bank]!;
      const data = bank.prepared;
      data.states[1 + bank.activeCount++] = prepared.localIndex;
      data.states[prepared.recordWord + 4] = item.transaction.activeSlot;
      data.states[prepared.recordWord + 5] = 1 - item.transaction.activeSlot;
      // Match the single-component Float64 division before its one f32 ABI conversion.
      data.stateFloats[prepared.recordWord + 6] =
        (0.5 * Math.abs(view.projection[5]!) * physicalHeight) / prepared.source.maximumPixelsPerEdge;
      data.stateFloats[prepared.recordWord + 7] = prepared.source.hysteresis;
      item.pendingView = view.viewRevision;
      item.pendingProjection = view.projectionRevision;
      item.pendingHeight = physicalHeight;
      item.pendingResidency = prepared.source.residencyRevision;
      item.pendingConfig = item.configRevision;
    }
    this._needsEncode = false;
    for (const bank of this._banks) {
      if (bank.activeCount === 0) {
        continue;
      }
      const data = bank.prepared;
      this._backend.device.queue.writeBuffer(
        bank.buffers[1]!.resource.resource!,
        0,
        data.states.buffer as ArrayBuffer,
        0,
        Math.max(data.prefixWords, bank.dirtyEndWord) * 4
      );
      this.stateUploads++;
      bank.dirtyEndWord = 0;
      this._needsEncode = true;
    }
    this._dirty = false;
  }

  /** Use the existing frame encoder; each active physical storage BANK owns one pass, with one workgroup per active component. */
  encode(encoder: GPUCommandEncoder): void {
    if (!this._needsEncode) {
      return;
    }
    const revision = ++this._revision;
    for (const bank of this._banks) {
      if (bank.activeCount === 0) {
        continue;
      }
      for (let active = 0; active < bank.activeCount; active++) {
        const local = bank.prepared.states[1 + active]!;
        const item = this._components[bank.prepared.components[local]!]!;
        item.transaction.stage(revision, this._backend.frameSubmissionSerial);
        item.encodes++;
      }
      const pass = encoder.beginComputePass({ label: scenePassDefinitions.nativeGeometrySelect.label });
      pass.setPipeline(this._program.pipeline.pipeline!);
      pass.setBindGroup(0, bank.group);
      if (bank.rootCoverage !== undefined) {
        pass.setBindGroup(1, bank.rootCoverage);
      }
      pass.dispatchWorkgroups(bank.activeCount);
      pass.end();
      this.selectionPasses++;
      this.selectionWorkgroups += bank.activeCount;
    }
    this._pending = true;
    this._needsEncode = false;
  }

  /** Borrowed diagnostic ranges, not ownership or per-frame readback. Offsets and lengths are u32 words. */
  borrowComponent(component: number) {
    const item = this._components[component]!.prepared;
    const bank = this._banks[item.bank]!;
    return {
      data: item.data,
      maskBuffer: bank.buffers[2]!.resource.resource!,
      maskWord: item.maskWord,
      requestWord: item.requestWord,
      indirectBuffer: bank.buffers[3]!.resource.resource!,
      argumentWord: item.argumentWord,
    };
  }

  inspect() {
    this._settle();
    return {
      banks: this._banks.length,
      selectionPasses: this.selectionPasses,
      selectionWorkgroups: this.selectionWorkgroups,
      viewUploads: this.viewUploads,
      stateUploads: this.stateUploads,
      components: this._components.map((item) => ({
        activeSlot: item.transaction.activeSlot,
        pending: item.transaction.pending,
        hasHistory: item.transaction.activeRevision !== -1,
        selectionEncodes: item.encodes,
        cpuSelectionPasses: item.prepared.source.selectionPasses,
      })),
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._settle();
    this._destroyed = true;
    for (const item of this._components) {
      item.draws?.splice(0);
    }
    if (this._ownsProgram) {
      this._program.destroy();
    }
    for (const buffer of this._buffers) {
      this._backend.buffers!.releaseBacking(buffer);
    }
  }

  /** @private Only accepted Scene submissions advance each independent history. A discarded encoded attempt remains dirty. */
  private _settle(): void {
    if (!this._pending) {
      return;
    }
    for (const item of this._components) {
      if (!item.transaction.pending) {
        continue;
      }
      if (item.transaction.settle(this._backend.frameSubmissionSerial)) {
        item.view = item.pendingView;
        item.projection = item.pendingProjection;
        item.height = item.pendingHeight;
        item.residency = item.pendingResidency;
        item.config = item.pendingConfig;
      } else {
        this._dirty = true;
      }
    }
    this._pending = false;
  }
}
