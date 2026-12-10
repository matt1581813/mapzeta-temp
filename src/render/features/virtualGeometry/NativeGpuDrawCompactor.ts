import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { ManagedBufferBacking } from '../../gpu/buffers/GpuBufferManager.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import { scenePassDefinitions } from '../../pipeline/scenePassDefinitions.js';
import type { NativeGeometryStreams } from './NativeGeometryPool.js';
import type { NativeGpuLodBatch } from './NativeGpuLodBatch.js';
import code from './shaders/nativeGpuDrawCompact.wgsl';

interface SelectionGroup {
  readonly components: readonly number[];
  readonly clusterBase: Uint32Array;
  readonly mapping: Uint32Array;
  readonly mappingBuffer: GPUBuffer;
  readonly clusters: number;
  readonly tiles: number;
  readonly groups: readonly GPUBindGroup[];
  readonly offsets: readonly GPUBuffer[];
  readonly residentBuffers: readonly GPUBuffer[];
  readonly residentIndices: readonly Uint32Array<ArrayBuffer>[];
  readonly tileCounts: readonly Uint16Array<ArrayBuffer>[];
  readonly residentCounts: number[];
  residencyDirty: boolean;
}
interface GeometryOutput {
  readonly indices: GPUBuffer;
  readonly arguments: GPUBuffer;
}
interface ComponentDrawRange {
  readonly base: IndexedDraw;
  readonly packets: (IndexedDraw | undefined)[];
  readonly draws: IndexedDraw[];
  readonly revision: { value: number };
}

const unresidentBank = 0xffffffff;

type PreparedComponent = ReturnType<NativeGpuLodBatch['borrowStorage']>['components'][number];
interface ComponentLocation {
  readonly prepared: PreparedComponent;
  readonly group: SelectionGroup;
}

function allocateCompactBuffer(
  backend: WebGPUBackend,
  owned: ManagedBufferBacking[],
  label: string,
  size: number,
  usage: GPUBufferUsageFlags
): GPUBuffer {
  const result = backend.buffers!.tryCreateBacking({ label: 'native compact ' + label, size, usage });
  if ('reason' in result) {
    throw new RangeError('Native compaction backing rejected: ' + result.reason, { cause: result });
  }
  owned.push(result);
  return result.resource.resource!;
}

/** Compact selected indices on GPU and retain draws only for each component's resident geometry BANKs. */
export class NativeGpuDrawCompactor {
  private readonly _residentPages: Uint16Array;
  private readonly _drawRanges: (ComponentDrawRange | undefined)[];
  private readonly _groups: SelectionGroup[] = [];
  private readonly _componentLocations: (ComponentLocation | undefined)[];
  private _destroyed = false;
  encodes = 0;
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _componentCapacity: number,
    private readonly _geometry: readonly NativeGeometryStreams[],
    private readonly _layout: GPUBindGroupLayout,
    private readonly _outputs: readonly GeometryOutput[],
    private readonly _buffers: ManagedBufferBacking[],
    private readonly _module: ShaderModuleHandle,
    private readonly _pipelines: readonly PipelineHandle<GPUComputePipeline>[]
  ) {
    this._residentPages = new Uint16Array(_componentCapacity * _geometry.length);
    this._drawRanges = new Array(_componentCapacity);
    this._componentLocations = new Array(_componentCapacity);
  }

  /** Original full-membership entry, with the same component IDs and output budget. */
  static async create(
    backend: WebGPUBackend,
    selection: NativeGpuLodBatch,
    geometry: readonly NativeGeometryStreams[]
  ): Promise<NativeGpuDrawCompactor> {
    const compact = await NativeGpuDrawCompactor.createWithCapacity(
      backend,
      geometry,
      selection.borrowStorage().components.length
    );
    try {
      await compact.addSelection(selection);
      return compact;
    } catch (error) {
      compact.destroy();
      throw error;
    }
  }

  /** Reserve one output per geometry buffer and stable argument slots for the admitted scene. */
  static async createWithCapacity(
    backend: WebGPUBackend,
    geometry: readonly NativeGeometryStreams[],
    componentCapacity: number
  ): Promise<NativeGpuDrawCompactor> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('GPU compaction requires the existing buffer manager.');
    }
    const buffers: ManagedBufferBacking[] = [];
    const pipelines: PipelineHandle<GPUComputePipeline>[] = [];
    let module: ShaderModuleHandle | undefined;
    try {
      const layout = await backend.bindGroupLayouts.getOrCreate({
        entries: [0, 1, 2, 3, 4, 5, 6, 7].map((binding) => ({
          binding,
          visibility: 4,
          buffer: {
            type:
              binding === 0
                ? 'uniform'
                : binding === 1 || binding === 2 || binding === 5 || binding === 7
                  ? 'read-only-storage'
                  : 'storage',
          },
        })),
      });
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const pipelineLayout = await backend.pipelineLayouts.getOrCreate([layout, empty, empty, empty]);
      module = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'nativeLod.compact',
          stage: 'compute',
          entryPoints: ['countRanges', 'prefixTiles', 'prefixRanges', 'copyRanges'],
          code,
        }),
      });
      for (const entryPoint of ['countRanges', 'prefixTiles', 'prefixRanges', 'copyRanges']) {
        pipelines.push(
          await backend.pipelineCompiler.acquireCompute({
            layout: pipelineLayout,
            compute: { module, entryPoint },
          })
        );
      }
      const outputs = geometry.map((streams) => ({
        indices: allocateCompactBuffer(
          backend,
          buffers,
          'indices',
          streams.indices.size,
          GPUBufferUsage.STORAGE | GPUBufferUsage.INDEX | GPUBufferUsage.COPY_SRC
        ),
        arguments: allocateCompactBuffer(
          backend,
          buffers,
          'arguments',
          componentCapacity * 20,
          GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC
        ),
      }));
      return new NativeGpuDrawCompactor(
        backend,
        componentCapacity,
        geometry,
        layout.layout,
        outputs,
        buffers,
        module,
        pipelines
      );
    } catch (error) {
      for (const pipeline of pipelines) {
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

  /** Attach a ready selection group without allocating another compacted index output.
   * Slot IDs refer to the original scene order and remain stable across publications.
   * Build resources off to the side because earlier groups can keep rendering across the binding awaits.
   */
  async addSelection(selection: NativeGpuLodBatch, componentIds?: readonly number[]): Promise<void> {
    if (selection.output !== 'indexed') {
      throw new TypeError('GPU index compaction requires indexed LOD output.');
    }
    const backend = this._backend;
    const geometry = this._geometry;
    const storage = selection.borrowStorage();
    const buffers: ManagedBufferBacking[] = [];
    const groups: SelectionGroup[] = [];
    try {
      for (const bank of storage.banks) {
        const clusterBase = new Uint32Array(bank.components.length + 1);
        for (let local = 0; local < bank.components.length; local++) {
          clusterBase[local + 1] =
            clusterBase[local]! + storage.components[bank.components[local]!]!.data.clusters;
        }
        const clusters = clusterBase[bank.components.length]!;
        const tiles = bank.components.reduce(
          (sum, component) => sum + Math.ceil(storage.components[component]!.data.clusters / 64),
          0
        );
        const mapping = new Uint32Array(4 + bank.components.length * 4 + clusters * 4 + tiles * 4);
        const tileCounts = geometry.map(() => new Uint16Array(tiles));
        let residencyDirty = false;
        const clusterTable = 4 + bank.components.length * 4;
        const tileTable = clusterTable + clusters * 4;
        let firstTile = 0;
        for (let local = 0; local < bank.components.length; local++) {
          const component = bank.components[local]!;
          const prepared = storage.components[component]!;
          const outputComponent = componentIds?.[component] ?? component;
          const record = 4 + local * 4;
          const firstCluster = clusterBase[local]!;
          const rootBank = prepared.installedRootBank;
          const rootClusters = rootBank === undefined ? 0 : prepared.data.source.pageClusterBase[1]!;
          if (rootBank !== undefined) {
            const counts = tileCounts[rootBank]!;
            for (let first = 0; first < rootClusters; first += 64) {
              counts[firstTile + Math.floor(first / 64)] = Math.min(rootClusters - first, 64);
            }
            residencyDirty = true;
          }
          mapping[record] = outputComponent;
          mapping[record + 1] = firstCluster;
          mapping[record + 2] = prepared.data.clusters;
          mapping[record + 3] = firstTile;
          for (let cluster = 0; cluster < prepared.data.clusters; cluster++) {
            const offset = clusterTable + (firstCluster + cluster) * 4;
            mapping[offset] = prepared.argumentWord + cluster * 5;
            mapping[offset + 1] = cluster < rootClusters ? rootBank! : unresidentBank;
            mapping[offset + 2] = outputComponent;
            mapping[offset + 3] = firstTile + Math.floor(cluster / 64);
          }
          for (let first = 0; first < prepared.data.clusters; first += 64) {
            const offset = tileTable + firstTile * 4;
            mapping[offset] = outputComponent;
            mapping[offset + 1] = firstCluster + first;
            mapping[offset + 2] = Math.min(64, prepared.data.clusters - first);
            firstTile++;
          }
        }
        const mappingBuffer = allocateCompactBuffer(
          backend,
          buffers,
          'mapping',
          mapping.byteLength,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
        backend.device.queue.writeBuffer(mappingBuffer, 0, mapping);
        const nativeGroups: GPUBindGroup[] = [];
        const offsetBuffers: GPUBuffer[] = [];
        const residentBuffers: GPUBuffer[] = [];
        for (let physical = 0; physical < geometry.length; physical++) {
          const parameters = allocateCompactBuffer(
            backend,
            buffers,
            'parameters',
            16,
            GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
          );
          backend.device.queue.writeBuffer(
            parameters,
            0,
            new Uint32Array([physical, bank.components.length, this._componentCapacity, clusters])
          );
          const offsets = allocateCompactBuffer(
            backend,
            buffers,
            'offsets',
            (clusters + tiles) * 4,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
          );
          const resident = allocateCompactBuffer(
            backend,
            buffers,
            'resident tiles',
            tiles * 4,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
          );
          offsetBuffers.push(offsets);
          residentBuffers.push(resident);
          const output = this._outputs[physical]!;
          const resources = [
            parameters,
            bank.arguments,
            mappingBuffer,
            offsets,
            output.arguments,
            geometry[physical]!.indices,
            output.indices,
            resident,
          ];
          nativeGroups.push(
            await backend.createBindGroup({
              label: 'native compact',
              layout: this._layout,
              entries: resources.map((buffer, binding) => ({ binding, resource: { buffer } })),
            })
          );
        }
        groups.push({
          components: bank.components,
          clusterBase,
          mapping,
          mappingBuffer,
          clusters,
          tiles,
          groups: nativeGroups,
          offsets: offsetBuffers,
          residentBuffers,
          residentIndices: geometry.map(() => new Uint32Array(tiles)),
          tileCounts,
          residentCounts: geometry.map(() => 0),
          residencyDirty,
        });
      }
    } catch (error) {
      for (const buffer of buffers) {
        backend.buffers!.releaseBacking(buffer);
      }
      throw error;
    }
    this._buffers.push(...buffers);
    for (const group of groups) {
      for (const component of group.components) {
        const outputComponent = componentIds?.[component] ?? component;
        const prepared = storage.components[component]!;
        this._componentLocations[outputComponent] = { prepared, group };
        if (prepared.installedRootBank !== undefined) {
          this._residentPages[outputComponent * geometry.length + prepared.installedRootBank] = 1;
        }
      }
    }
    this._groups.push(...groups);
  }

  /** Publish one page's BANK (or 0xffffffff on eviction) before reuse or readiness reaches the next frame. */
  setPageBank(component: number, page: number, bank: number): void {
    const { prepared, group } = this._componentLocations[component]!;
    const first = prepared.data.source.pageClusterBase[page]!;
    const end = prepared.data.source.pageClusterBase[page + 1]!;
    const firstWord = 4 + group.components.length * 4 + (group.clusterBase[prepared.localIndex]! + first) * 4;
    // Every admitted page has clusters, and this event moves all of them together.
    const previousBank = group.mapping[firstWord + 1]!;
    if (previousBank === bank) {
      return;
    }
    for (let cluster = first; cluster < end; cluster++) {
      const word = firstWord + (cluster - first) * 4;
      const tile = group.mapping[word + 3]!;
      if (previousBank !== unresidentBank) {
        group.tileCounts[previousBank]![tile]!--;
      }
      if (bank !== unresidentBank) {
        group.tileCounts[bank]![tile]!++;
      }
      group.mapping[word + 1] = bank;
    }
    group.residencyDirty = true;
    this._backend.device.queue.writeBuffer(
      group.mappingBuffer,
      firstWord * 4,
      group.mapping.buffer as ArrayBuffer,
      firstWord * 4,
      (end - first) * 16
    );

    const residencyOffset = component * this._outputs.length;
    let membershipChanged = false;
    if (previousBank !== unresidentBank) {
      const index = residencyOffset + previousBank;
      membershipChanged = --this._residentPages[index]! === 0;
    }
    if (bank !== unresidentBank) {
      const index = residencyOffset + bank;
      membershipChanged = this._residentPages[index] === 0 || membershipChanged;
      this._residentPages[index]!++;
    }
    const range = this._drawRanges[component];
    if (membershipChanged && range !== undefined) {
      this._updateDrawRange(component, range);
    }
  }

  /** Register the component's surface consumer once and lend it a stable, ascending BANK list. */
  createDraws(component: number, base: IndexedDraw): readonly IndexedDraw[] {
    const range: ComponentDrawRange = { base, packets: [], draws: [], revision: { value: 0 } };
    this._drawRanges[component] = range;
    this._updateDrawRange(component, range);
    return range.draws;
  }

  /** Attachment adoption changes pipelines and bindings of every previously materialized BANK packet. */
  refreshSurface(component: number): void {
    const { base, packets, revision } = this._drawRanges[component]!;
    for (const draw of packets) {
      if (draw !== undefined) {
        draw.pipeline = base.pipeline;
        draw.temporal = base.temporal;
      }
    }
    revision.value++;
  }

  /** Update the bundle revision only when a BANK enters or leaves this component's resident set. */
  private _updateDrawRange(component: number, range: ComponentDrawRange): void {
    const { draws, packets, revision } = range;
    const previousHead = draws[0];
    if (previousHead !== undefined) {
      delete previousHead.bundleRange;
    }
    draws.length = 0;
    const residencyOffset = component * this._outputs.length;
    for (let physical = 0; physical < this._outputs.length; physical++) {
      if (this._residentPages[residencyOffset + physical] === 0) {
        continue;
      }
      let draw = packets[physical];
      if (draw === undefined) {
        const output = this._outputs[physical]!;
        draw = {
          ...range.base,
          positions: this._geometry[physical]!.positions,
          indices: output.indices,
          indexFormat: 'uint32',
          indexCount: 0,
          indirect: { buffer: output.arguments, offset: component * 20 },
          bundleRevision: revision,
        };
        packets[physical] = draw;
      }
      draws.push(draw);
    }
    if (draws.length !== 0) {
      draws[0]!.bundleRange = draws;
    }
    revision.value++;
  }

  /** Count, prefix and copy stay in the existing Scene encoder; dispatch boundaries order their storage accesses. */
  encode(encoder: GPUCommandEncoder): void {
    for (const group of this._groups) {
      if (group.residencyDirty) {
        // Residency changes only at install/evict. Camera motion reuses these finite CPU/GPU worklists.
        for (let physical = 0; physical < group.tileCounts.length; physical++) {
          const counts = group.tileCounts[physical]!;
          const indices = group.residentIndices[physical]!;
          let count = 0;
          for (let tile = 0; tile < counts.length; tile++) {
            if (counts[tile] !== 0) {
              indices[count++] = tile;
            }
          }
          group.residentCounts[physical] = count;
          if (count !== 0) {
            this._backend.device.queue.writeBuffer(
              group.residentBuffers[physical]!,
              0,
              indices.buffer,
              0,
              count * 4
            );
          }
        }
        group.residencyDirty = false;
      }
      // Unlisted tiles must contribute zero after eviction, rather than retaining an old prefix count.
      for (const offsets of group.offsets) {
        encoder.clearBuffer(offsets, group.clusters * 4, group.tiles * 4);
      }
    }
    const pass = encoder.beginComputePass({
      label: scenePassDefinitions.nativeGeometrySelect.label + ' compact',
    });
    pass.setPipeline(this._pipelines[0]!.pipeline!);
    for (const group of this._groups) {
      for (let physical = 0; physical < group.groups.length; physical++) {
        const count = group.residentCounts[physical]!;
        if (count === 0) {
          continue;
        }
        pass.setBindGroup(0, group.groups[physical]!);
        pass.dispatchWorkgroups(count);
      }
    }
    pass.setPipeline(this._pipelines[1]!.pipeline!);
    for (const group of this._groups) {
      for (const bindings of group.groups) {
        pass.setBindGroup(0, bindings);
        pass.dispatchWorkgroups(Math.ceil(group.components.length / 64));
      }
    }
    pass.setPipeline(this._pipelines[2]!.pipeline!);
    for (const bindings of this._groups[0]!.groups) {
      pass.setBindGroup(0, bindings);
      pass.dispatchWorkgroups(1);
    }
    pass.setPipeline(this._pipelines[3]!.pipeline!);
    for (const group of this._groups) {
      for (let physical = 0; physical < group.groups.length; physical++) {
        const count = group.residentCounts[physical]!;
        if (count === 0) {
          continue;
        }
        pass.setBindGroup(0, group.groups[physical]!);
        pass.dispatchWorkgroups(count);
      }
    }
    pass.end();
    this.encodes++;
  }

  /** Cold diagnostic loan; native tests compare actual output indices and indirect records with the original CPU cut. */
  borrowOutputs(): readonly GeometryOutput[] {
    return this._outputs;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._drawRanges.length = 0;
    for (const pipeline of this._pipelines) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    this._backend.shaderCompiler.release(this._module);
    for (const buffer of this._buffers) {
      this._backend.buffers!.releaseBacking(buffer);
    }
  }
}
