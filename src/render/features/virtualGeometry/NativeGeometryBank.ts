import { readPackedClusterBoxes } from './readPackedClusterBoxes.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import { nativeLodClusterCount, nativeLodClusterStride } from '../../../shared/nanite/NativeLodDirectory.js';
import type { NativeStreamResult } from '../../../shared/nanite/NativeStream.js';
import { scenePassDefinitions } from '../../pipeline/scenePassDefinitions.js';
import code from './shaders/nativePageInstall.wgsl';
import decode from './shaders/nativePageDecode.wgsl';
import { NativeGeometryPool } from './NativeGeometryPool.js';
import type { NativeGeometryStreams } from './NativeGeometryPool.js';
import referenceCopy from './shaders/nativeReferenceCopy.wgsl';
import type {
  MeshoptGpuDecoder,
  DecodedMeshoptGpuBlock,
  MeshoptGpuInput,
} from '../../gpu/codecs/MeshoptGpuDecoder.js';
import { maximumMeshoptGpuBytes } from '../../gpu/codecs/MeshoptGpuDecoder.js';

/** A collection borrows the same installation program in every BANK on its device. */
export interface NativePageInstallationProgram {
  readonly layout: BindGroupLayoutRecord;
  readonly copyLayout: BindGroupLayoutRecord | undefined;
  readonly pipelines: readonly PipelineHandle<GPUComputePipeline>[];
  destroy(): void;
}

type NativePage = Extract<NativeStreamResult, { kind: 'page' }>;
interface PreparedNativePage {
  readonly physicalBank: number;
  encode(encoder: GPUCommandEncoder): void;
  settle(accepted: boolean): void;
}

interface StagedParameterWindow {
  readonly words: Uint32Array<ArrayBuffer>;
  readonly binding: GPUBufferBinding;
}

interface StagedInstallSource {
  readonly buffer: GPUBuffer;
  readonly ranges: readonly { readonly offset: number; readonly size: number }[];
  readonly parameters?: readonly StagedParameterWindow[];
  readonly finish?: () => void;
  release(): void;
}

/** Keep source payloads and relocated parameter windows in one submission-owned mapped buffer. */
function _stageInstallBatch(
  backend: WebGPUBackend,
  roots: readonly { readonly root: NativePage }[]
): StagedInstallSource | undefined {
  const alignment = backend.device.limits.minStorageBufferOffsetAlignment;
  const align = (size: number): number => Math.ceil(size / alignment) * alignment;
  let end = 0;
  const ranges = roots.map(({ root }) => {
    const offset = align(end);
    const size = root.data.source.byteLength;
    const parameterOffset = align(offset + size);
    end = parameterOffset + root.data.parameters.byteLength;
    return { offset, size, parameterOffset };
  });
  if (end > maximumMeshoptGpuBytes || ranges.some((range) => range.size === 0)) {
    return undefined;
  }
  const buffer = backend.createBufferResource({
    label: 'native install batch source and parameters',
    size: end,
    usage: GPUBufferUsage.STORAGE,
    mappedAtCreation: true,
  });
  let unmapped = false;
  try {
    const mapping = buffer.getMappedRange();
    const bytes = new Uint8Array(mapping);
    const parameters: StagedParameterWindow[] = roots.map(({ root }, index) => {
      const range = ranges[index]!;
      bytes.set(new Uint8Array(root.data.source), range.offset);
      const words = new Uint32Array(mapping, range.parameterOffset, root.data.parameters.length);
      words.set(root.data.parameters);
      return {
        words,
        binding: { buffer, offset: range.parameterOffset, size: words.byteLength },
      };
    });
    return {
      buffer,
      ranges,
      parameters,
      finish: (): void => {
        if (!unmapped) {
          unmapped = true;
          buffer.unmap();
        }
      },
      release: (): void => backend.releaseBufferResource(buffer),
    };
  } catch (error) {
    backend.releaseBufferResource(buffer);
    throw error;
  }
}

/** One bounded staging buffer provides aligned windows into the offline-decoded root bodies. */
function _stagePreparedRootBodies(
  backend: WebGPUBackend,
  roots: readonly { readonly root: NativePage }[]
): StagedInstallSource {
  const alignment = backend.device.limits.minStorageBufferOffsetAlignment;
  let cursor = 0;
  const ranges = roots.map(({ root }) => {
    const offset = Math.ceil(cursor / alignment) * alignment;
    const size = root.data.source.byteLength;
    cursor = offset + size;
    return { offset, size };
  });
  const buffer = backend.createBufferResource({
    label: 'prepared native root batch',
    size: cursor,
    usage: GPUBufferUsage.STORAGE,
    mappedAtCreation: true,
  });
  try {
    const target = new Uint8Array(buffer.getMappedRange());
    for (let index = 0; index < roots.length; index++) {
      target.set(new Uint8Array(roots[index]!.root.data.source), ranges[index]!.offset);
    }
    buffer.unmap();
    return { buffer, ranges, release: () => backend.releaseBufferResource(buffer) };
  } catch (error) {
    backend.releaseBufferResource(buffer);
    throw error;
  }
}

function _meshoptPageInputs(page: NativePage): readonly MeshoptGpuInput[] {
  const encoding = page.data.encoding!;
  return encoding.chunks.map((chunk) => ({
    source: new Uint8Array(page.data.source, chunk.byteOffset, chunk.storedByteLength),
    mode: encoding.mode,
    stride: encoding.stride,
    byteLength: chunk.byteLength,
    paddedByteLength: chunk.paddedByteLength,
  }));
}

/** Immutable fixed-cut index storage. BANK owns it; consumers borrow until they retire. */
export interface NativeBankCut {
  readonly positions: GPUBuffer;
  readonly normals: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly indexCount: number;
}
/** Small bounded f32 correctness BANK, not the final packed resident format or an eviction/LOD scheduler. */
export class NativeGeometryBank {
  private _destroyed = false;
  private _installing = false;
  private _retired = false;
  private readonly _slots: Int16Array;
  private readonly _publicationPins: Uint8Array;
  private _residentBytes: number;
  /** Actual page revocation only;the Scene Set owns the retained callback. */
  residencyChanged: ((page: number, ready: boolean) => void) | undefined;
  private readonly _installed: Uint8Array;
  private readonly _pageBoxes = new Map<number, Float32Array<ArrayBuffer>>();
  private readonly _cuts = new Map<'root' | 'full', NativeBankCut>();
  /**
   * @private Creation transfers the three registered buffers and prepared shader leases to this Scene owner.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    readonly key: string,
    readonly directory: NativeLodDirectory,
    readonly positions: GPUBuffer,
    readonly normals: GPUBuffer,
    readonly indices: GPUBuffer,
    readonly pool: NativeGeometryPool | undefined,
    private readonly _program: NativePageInstallationProgram,
    private readonly _ownsProgram: boolean,
    private readonly _maximumResidentBytes: number,
    private readonly _decoder: MeshoptGpuDecoder | undefined,
    private readonly _placementCount: number
  ) {
    this._installed = new Uint8Array(directory.pages.length);
    this._slots = new Int16Array(directory.pages.length).fill(-1);
    this._publicationPins = new Uint8Array(directory.pages.length);
    this._residentBytes = pool === undefined ? directory.vertexCount * 24 + directory.indexCount * 4 : 0;
  }
  /**
   * @param page Admitted resource-local page.
   * @returns Actual accepted-install state, never a CPU fetch-completion guess.
   */
  pageInstalled(page: number): boolean {
    return this._installed[page] !== 0;
  }

  /** Borrow immutable bounds from a resident native page in source-cluster order. */
  pickPageAddress(page: number) {
    const address = this.borrowPageAddress(page);
    if (!address) return undefined;
    return {
      ...address,
      vertexBase: this.pool
        ? this.pool.state.vertexBase[this._slots[page]!]!
        : this.directory.pages[page]!.vertexBase,
    };
  }
  borrowPageBoxes(page: number): Float32Array<ArrayBuffer> | undefined {
    return this._pageBoxes.get(page);
  }

  /** Installation/revocation event seam; callers never construct address snapshots in a frame loop. */
  borrowPageAddress(page: number): { bank: number; indexBase: number } | undefined {
    if (this._installed[page] === 0) {
      return undefined;
    }
    const slot = this._slots[page]!;
    return this.pool === undefined
      ? { bank: 0, indexBase: this.directory.pages[page]!.indexBase }
      : { bank: this.pool.state.bank[slot]!, indexBase: this.pool.state.indexBase[slot]! };
  }
  /** Prepare one small resource's bounded output storage and reusable installation pipelines.
   * @param backend Sole Scene GPU owner.
   * @param key Admitted sidecar SHA.
   * @param directory Resource-admitted complete metadata, not all geometry bytes.
   * @param maximumBytes Fixed mode:complete output budget. Pooled mode:this resource's reserved/installed page-byte quota,including pending installs;1..32MiB.
   * @param pool Optional shared resident storage;omission retains the accepted fixed-address path.
   * @param sharedProgram Installation program borrowed from the same collection and physical pool.
   * @param placementCount Number of placements that can draw this resource in one GPU cut.
   * 修改信息：Codex，2026-11-14；共享池模式仅按页占用物理地址，保留原固定BANK路径。
   * @returns Stable outputs shared by root and later single-page installations.
   * @throws Capacity or real native preparation error, cleaning partial resource ownership.
   */
  static async create(
    backend: WebGPUBackend,
    key: string,
    directory: NativeLodDirectory,
    maximumBytes: number,
    pool?: NativeGeometryPool,
    decoder?: MeshoptGpuDecoder,
    sharedProgram?: NativePageInstallationProgram,
    placementCount = 1
  ): Promise<NativeGeometryBank> {
    const bytes = directory.vertexCount * 24 + directory.indexCount * 4;
    if (
      !Number.isSafeInteger(maximumBytes) ||
      maximumBytes < 1 ||
      maximumBytes > 32 * 1024 * 1024 ||
      (pool === undefined && bytes > maximumBytes)
    ) {
      throw new RangeError('Native BANK output budget exceeded.');
    }
    if (pool !== undefined) {
      if (pool.backend !== backend) {
        throw new RangeError('Native pool belongs to a different GPU owner.');
      }
      for (const p of directory.pages) {
        if (
          p.vertexCount > pool.state.vertexCapacity ||
          p.triangleCount * 3 * placementCount > pool.state.indexCapacity
        ) {
          throw new RangeError('Native page cannot fit the physical pool.');
        }
      }
    }
    const program =
      sharedProgram ?? (await this.prepareInstallationProgram(backend, (pool?.banks.length ?? 0) > 1));
    const buffers: GPUBuffer[] = [];
    try {
      if (pool === undefined) {
        for (const [label, size, usage] of [
          ['positions', directory.vertexCount * 12, GPUBufferUsage.VERTEX],
          ['normals', directory.vertexCount * 12, GPUBufferUsage.VERTEX],
          ['indices', directory.indexCount * 4, GPUBufferUsage.INDEX],
        ] as const) {
          buffers.push(
            backend.createBufferResource({
              label: 'native BANK ' + label,
              size,
              usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | usage,
            })
          );
        }
      }
      return new NativeGeometryBank(
        backend,
        key,
        directory,
        pool?.positions ?? buffers[0]!,
        pool?.normals ?? buffers[1]!,
        pool?.indices ?? buffers[2]!,
        pool,
        program,
        sharedProgram === undefined,
        maximumBytes,
        decoder,
        placementCount
      );
    } catch (error) {
      for (const buffer of buffers) {
        backend.releaseBufferResource(buffer);
      }
      if (sharedProgram === undefined) {
        program.destroy();
      }
      throw error;
    }
  }

  /** Prepare once for the owning collection, including cross-BANK copies only when its pool needs them. */
  static async prepareInstallationProgram(
    backend: WebGPUBackend,
    crossBank: boolean
  ): Promise<NativePageInstallationProgram> {
    let module: ShaderModuleHandle | undefined;
    let copyModule: ShaderModuleHandle | undefined;
    let copyLayout: BindGroupLayoutRecord | undefined;
    const pipelines: PipelineHandle<GPUComputePipeline>[] = [];
    try {
      module = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'nativePages.install',
          stage: 'compute',
          entryPoints: ['main', 'references'],
          code: code + decode,
        }),
      });
      const group = await backend.bindGroupLayouts.getOrCreate({
        entries: [0, 1, 2, 3, 4].map((binding) => ({
          binding,
          visibility: 4,
          buffer: { type: binding < 2 ? 'read-only-storage' : 'storage' },
        })),
      });
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const layout = await backend.pipelineLayouts.getOrCreate([group, empty, empty, empty]);
      for (const entryPoint of ['main', 'references']) {
        pipelines.push(
          await backend.pipelineCompiler.acquireCompute({ layout, compute: { module, entryPoint } })
        );
      }
      if (crossBank) {
        copyModule = await backend.shaderCompiler.acquireModule({
          source: await createShaderSource({
            id: 'nativePages.copyReferences',
            stage: 'compute',
            entryPoints: ['copyReferences'],
            code: referenceCopy,
          }),
        });
        copyLayout = await backend.bindGroupLayouts.getOrCreate({
          entries: [0, 1, 2, 3, 4].map((binding) => ({
            binding,
            visibility: 4,
            buffer: { type: binding < 3 ? 'read-only-storage' : 'storage' },
          })),
        });
        const copyPipelineLayout = await backend.pipelineLayouts.getOrCreate([
          copyLayout,
          empty,
          empty,
          empty,
        ]);
        pipelines.push(
          await backend.pipelineCompiler.acquireCompute({
            layout: copyPipelineLayout,
            compute: { module: copyModule, entryPoint: 'copyReferences' },
          })
        );
      }
      return {
        layout: group,
        copyLayout,
        pipelines,
        destroy() {
          for (const pipeline of pipelines) {
            backend.pipelineCompiler.release(pipeline);
          }
          backend.shaderCompiler.release(module!);
          if (copyModule !== undefined) {
            backend.shaderCompiler.release(copyModule);
          }
        },
      };
    } catch (error) {
      for (const pipeline of pipelines) {
        backend.pipelineCompiler.release(pipeline);
      }
      if (copyModule !== undefined) {
        backend.shaderCompiler.release(copyModule);
      }
      if (module !== undefined) {
        backend.shaderCompiler.release(module);
      }
      throw error;
    }
  }

  /** Install exactly one new page, preserving every already installed output address.
   * @param result Direct-port page ownership matching this BANK's resource and fixed placement.
   * @param signal Existing installation cancellation,checked at real asynchronous preparation boundaries.
   * 修改信息：Codex，2026-11-14；引用地址在安装边界重映射，准备期间锁住真实依赖物理槽。
   * @returns True for an accepted installation;false for an already installed page;undefined when finite resident capacity is protected.
   * @throws Resource identity/dependency/ownership error or actual native compilation/submission failure.
   */
  async install(result: NativePage, signal?: AbortSignal): Promise<boolean | undefined> {
    const prepared = await this._prepareInstallation(result, signal);
    if (prepared === false || prepared === undefined) {
      return prepared;
    }
    let accepted = false;
    try {
      const encoder = this._backend.createTextureWorkEncoder();
      prepared.encode(encoder);
      this._backend.submitTextureWork(encoder);
      accepted = true;
      return true;
    } finally {
      prepared.settle(accepted);
    }
  }

  /**
   * @internal Install bounded, independent roots on one Scene device. A single root uses the existing page path.
   * Roots are published only after the shared submission succeeds. Reservations and decoded bytes
   * remain owned through command preparation and are unwound if any page or the submission fails.
   */
  static async installRootBatch(
    backend: WebGPUBackend,
    roots: readonly { readonly bank: NativeGeometryBank; readonly root: NativePage }[],
    signal?: AbortSignal
  ): Promise<void> {
    if (roots.length === 1) {
      const { bank, root } = roots[0]!;
      if ((await bank.install(root, signal)) !== true) {
        throw new Error('Native root batch could not reserve its root page.');
      }
      return;
    }
    const decoded: StagedInstallSource =
      _stageInstallBatch(backend, roots) ?? _stagePreparedRootBodies(backend, roots);
    const pages: PreparedNativePage[] = [];
    const banks = new Map<number, PreparedNativePage[]>();
    let accepted = false;
    try {
      for (let index = 0; index < roots.length; index++) {
        const { bank, root } = roots[index]!;
        const page = await bank._prepareInstallation(
          root,
          signal,
          {
            buffer: decoded.buffer,
            ...decoded.ranges[index]!,
          },
          decoded.parameters?.[index]
        );
        if (page === false || page === undefined) {
          throw new Error('Native root batch could not reserve every root page.');
        }
        pages.push(page);
        let group = banks.get(page.physicalBank);
        if (group === undefined) {
          group = [];
          banks.set(page.physicalBank, group);
        }
        group.push(page);
      }
      decoded.finish?.();
      const encoder = backend.createTextureWorkEncoder();
      for (const bank of banks.values()) {
        for (const page of bank) {
          page.encode(encoder);
        }
      }
      backend.submitTextureWork(encoder);
      accepted = true;
    } finally {
      try {
        for (const page of pages) {
          page.settle(accepted);
        }
      } finally {
        decoded.release();
      }
    }
  }

  /**
   * Share decoder/readback and a queue submission across pages from different resources.
   * Each prepared reservation still owns its parent pins, cancellation and commit.
   */
  static async installDetailBatch(
    backend: WebGPUBackend,
    decoder: MeshoptGpuDecoder,
    entries: readonly {
      readonly bank: NativeGeometryBank;
      readonly root: NativePage;
      readonly job: { readonly signal: AbortSignal };
    }[]
  ): Promise<readonly PromiseSettledResult<boolean | undefined>[]> {
    if (entries.length === 1) {
      const { bank, root, job } = entries[0]!;
      return Promise.allSettled([bank.install(root, job.signal)]);
    }
    const decoded: StagedInstallSource = entries.every(({ root }) => root.data.encoding === undefined)
      ? (_stageInstallBatch(backend, entries) ?? _stagePreparedRootBodies(backend, entries))
      : await decoder.decodeBlocks(entries.map(({ root }) => _meshoptPageInputs(root)));
    const outcomes = new Array<PromiseSettledResult<boolean | undefined>>(entries.length);
    const prepared: { readonly index: number; readonly page: PreparedNativePage; encoded: boolean }[] = [];
    let accepted = false;
    try {
      for (let index = 0; index < entries.length; index++) {
        const { bank, root, job } = entries[index]!;
        try {
          const page = await bank._prepareInstallation(
            root,
            job.signal,
            {
              buffer: decoded.buffer,
              ...decoded.ranges[index]!,
            },
            decoded.parameters?.[index]
          );
          if (page === false || page === undefined) {
            outcomes[index] = { status: 'fulfilled', value: page };
          } else {
            prepared.push({ index, page, encoded: false });
          }
        } catch (error) {
          outcomes[index] = { status: 'rejected', reason: error };
        }
      }
      if (prepared.length !== 0) {
        decoded.finish?.();
        const encoder = backend.createTextureWorkEncoder();
        let count = 0;
        for (const value of prepared) {
          const { job } = entries[value.index]!;
          if (job.signal.aborted) {
            outcomes[value.index] = { status: 'rejected', reason: job.signal.reason };
          } else {
            value.page.encode(encoder);
            value.encoded = true;
            count++;
          }
        }
        if (count !== 0) {
          backend.submitTextureWork(encoder);
        }
        accepted = true;
        for (const value of prepared) {
          if (value.encoded) {
            outcomes[value.index] = { status: 'fulfilled', value: true };
          }
        }
      }
      return outcomes;
    } catch (error) {
      for (const { index } of prepared) {
        if (outcomes[index] === undefined) {
          outcomes[index] = { status: 'rejected', reason: error };
        }
      }
      return outcomes;
    } finally {
      try {
        for (const { page, encoded } of prepared) {
          page.settle(accepted && encoded);
        }
      } finally {
        decoded.release();
      }
    }
  }

  private async _prepareInstallation(
    result: NativePage,
    signal?: AbortSignal,
    sharedSource?: GPUBufferBinding,
    parameterWindow?: StagedParameterWindow
  ): Promise<PreparedNativePage | false | undefined> {
    signal?.throwIfAborted();
    if (this._destroyed) {
      throw new Error('Native BANK is retired.');
    }
    const page = this.directory.pages[result.pageIndex];
    const clusterCount = page === undefined ? 0 : nativeLodClusterCount(page.clusters);
    if (
      result.key !== this.key ||
      page === undefined ||
      result.vertexBase !== page.vertexBase ||
      result.indexBase !== page.indexBase ||
      result.data.vertexCount !== page.vertexCount ||
      result.data.triangleCount !== page.triangleCount ||
      result.data.clusterCount !== clusterCount
    ) {
      throw new Error('Native page belongs to a different BANK placement.');
    }
    if (this._installed[result.pageIndex] !== 0) {
      return false;
    }
    if (this._installing) {
      throw new Error('Native BANK installation is already active.');
    }
    for (const dependency of page.dependencies) {
      if (this._installed[dependency] === 0) {
        throw new Error('Native BANK dependency is not installed.');
      }
    }
    const pageBoxes = readPackedClusterBoxes(result.data);
    this._installing = true;
    const temporary: GPUBuffer[] = [];
    const locked: number[] = [];
    let slot = -1;
    let prepared: PreparedNativePage | undefined;
    let decodedSource: DecodedMeshoptGpuBlock | undefined;
    const settle = (accepted: boolean): void => {
      // A successful submit puts the new geometry before later frames on the same queue.
      if (accepted) {
        this._installed[result.pageIndex] = 1;
        if (pageBoxes) {
          this._pageBoxes.set(result.pageIndex, pageBoxes);
        }
        if (this.pool !== undefined && result.pageIndex !== 0) {
          this._publicationPins[result.pageIndex] = 1;
        }
      }
      decodedSource?.release();
      for (const buffer of temporary) {
        this._backend.releaseBufferResource(buffer);
      }
      if (this.pool !== undefined) {
        for (const dependency of locked) {
          this.pool.unpin(dependency);
        }
        if (slot !== -1 && !accepted) {
          this.pool.unpin(slot);
          this.pool.release(slot);
        }
      }
      this._installing = false;
      if (this._destroyed) {
        this._dispose();
      }
    };
    try {
      let singleStage: StagedInstallSource | undefined;
      let parameters = result.data.parameters;
      let streams: NativeGeometryStreams = this;
      let physicalBank = 0;
      let foreignCopies: Map<number, number[]> | undefined;
      if (this.pool !== undefined) {
        // Protect every actual flattened reference target before allocation can evict an unlocked dependency.
        const used = new Uint8Array(this.directory.pages.length);
        const table = parameters[37]!;
        const localStart = page.vertexBase;
        const localEnd = localStart + page.vertexCount;
        const pageBytes = page.vertexCount * 24 + page.triangleCount * 12;
        const root = this.directory.pages[0]!;
        let requiredBytes =
          pageBytes + (result.pageIndex === 0 ? 0 : root.vertexCount * 24 + root.triangleCount * 12);
        for (let i = 0; i < page.vertexCount; i++) {
          const address = parameters[table + i]!;
          if (address >= localStart && address < localEnd) {
            continue;
          }
          const target = this._logicalPage(address);
          if (used[target] !== 0) {
            continue;
          }
          used[target] = 1;
          const dependency = this._slots[target]!;
          if (dependency === -1 || this._installed[target] === 0) {
            throw new Error('Native transcode target is not physically resident.');
          }
          this.pool.pin(dependency);
          locked.push(dependency);
          if (target !== 0) {
            const source = this.directory.pages[target]!;
            requiredBytes += source.vertexCount * 24 + source.triangleCount * 12;
          }
        }
        // This required root/source overlap cannot be removed by waiting for another component to release space.
        if (requiredBytes > this._maximumResidentBytes) {
          throw new RangeError('Native transcode working set exceeds this resource resident byte quota.');
        }
        slot = this._slots[result.pageIndex]!;
        if (slot === -1) {
          while (this._residentBytes + pageBytes > this._maximumResidentBytes) {
            const victim = this.pool.state.oldestUnpinned(this._slots);
            if (victim === -1) {
              return undefined;
            }
            this.pool.release(victim);
          }
          const indices = page.triangleCount * 3;
          slot = this.pool.reserve(
            this,
            result.pageIndex,
            page.vertexCount,
            indices,
            indices * this._placementCount
          );
          if (slot === -1) {
            return undefined;
          }
          this._slots[result.pageIndex] = slot;
          this._residentBytes += pageBytes;
        } else {
          // The group lease and the encoder/publication own independent references to this slot.
          this.pool.pin(slot);
        }
        const targetBank = this.pool.state.bank[slot]!;
        physicalBank = targetBank;
        streams = this.pool.banks[targetBank]!;
        if (this.pool.banks.length > 1) {
          foreignCopies = new Map();
        }
        if (
          parameterWindow === undefined &&
          sharedSource === undefined &&
          result.data.encoding === undefined
        ) {
          singleStage = _stageInstallBatch(this._backend, [{ root: result }]);
          if (singleStage !== undefined) {
            temporary.push(singleStage.buffer);
            const range = singleStage.ranges[0]!;
            sharedSource = { buffer: singleStage.buffer, offset: range.offset, size: range.size };
            parameterWindow = singleStage.parameters?.[0];
          }
        }
        parameters = parameterWindow?.words ?? new Uint32Array(parameters);
        const vertexDelta = this.pool.state.vertexBase[slot]! - page.vertexBase;
        const indexDelta = this.pool.state.indexBase[slot]! - page.indexBase;
        for (let c = 0; c < clusterCount; c++) {
          const base = c * 64;
          parameters[base + 23] = parameters[base + 23]! + vertexDelta;
          const firstIndex = parameters[base + 24]!;
          // A root can include transcode dependencies with vertices but no output triangles.
          if (firstIndex !== 0xffffffff) {
            parameters[base + 24] = firstIndex + indexDelta;
          }
          parameters[base + 38] = this.pool.state.vertexBase[slot]!;
        }
        for (let i = 0; i < page.vertexCount; i++) {
          const address = parameters[table + i]!;
          // Local references move with this page even when they point to a different vertex.
          if (address >= localStart && address < localEnd) {
            parameters[table + i] = address + vertexDelta;
            continue;
          }
          const target = this._logicalPage(address);
          const sourceSlot = this._slots[target]!;
          const sourceVertex =
            this.pool.state.vertexBase[sourceSlot]! + address - this.directory.pages[target]!.vertexBase;
          const sourceBank = this.pool.state.bank[sourceSlot]!;
          if (sourceBank === targetBank) {
            parameters[table + i] = sourceVertex;
          } else {
            parameters[table + i] = 0xffffffff;
            let copies = foreignCopies!.get(sourceBank);
            if (copies === undefined) {
              copies = [];
              foreignCopies!.set(sourceBank, copies);
            }
            copies.push(sourceVertex, this.pool.state.vertexBase[slot]! + i);
          }
        }
      }
      let sourceBinding = sharedSource;
      if (result.data.encoding !== undefined && sourceBinding === undefined) {
        if (this._decoder === undefined) {
          throw new Error('Encoded native geometry requires its shared GPU decoder.');
        }
        decodedSource = await this._decoder.decodeChunks(_meshoptPageInputs(result), signal);
        sourceBinding = { buffer: decodedSource.buffer };
      }
      singleStage?.finish?.();
      let parameterBuffer: GPUBuffer | undefined;
      if (parameterWindow === undefined) {
        for (const [label, data] of [
          ...(sourceBinding === undefined ? [['source', new Uint8Array(result.data.source)] as const] : []),
          ['parameters', new Uint8Array(parameters.buffer)] as const,
        ]) {
          const buffer = this._backend.createBufferResource({
            label: 'native page ' + label,
            size: data.byteLength,
            usage: GPUBufferUsage.STORAGE,
            mappedAtCreation: true,
          });
          temporary.push(buffer);
          new Uint8Array(buffer.getMappedRange()).set(data);
          buffer.unmap();
          if (label === 'source') {
            sourceBinding = { buffer };
          } else {
            parameterBuffer = buffer;
          }
        }
      }
      const buffers = [streams.positions, streams.normals, streams.indices];
      const bindings = await this._backend.createBindGroup({
        layout: this._program.layout.layout,
        entries: [
          { binding: 0, resource: sourceBinding! },
          { binding: 1, resource: parameterWindow?.binding ?? { buffer: parameterBuffer! } },
          ...buffers.map((buffer, index) => ({ binding: index + 2, resource: { buffer } })),
        ],
      });
      // The owner can be explicitly removed while native binding preparation awaits; never publish into retired storage.
      if (this._destroyed) {
        throw new Error('Native BANK retired during page preparation.');
      }
      signal?.throwIfAborted();
      const referenceGroups: { group: GPUBindGroup; count: number }[] = [];
      for (const [sourceBank, words] of foreignCopies ?? []) {
        const source = this.pool!.banks[sourceBank]!;
        const data = new Uint32Array(words);
        const mapping = this._backend.createBufferResource({
          label: 'native cross-BANK reference map',
          size: data.byteLength,
          usage: GPUBufferUsage.STORAGE,
          mappedAtCreation: true,
        });
        temporary.push(mapping);
        new Uint32Array(mapping.getMappedRange()).set(data);
        mapping.unmap();
        const group = await this._backend.createBindGroup({
          label: 'native cross-BANK references',
          layout: this._program.copyLayout!.layout,
          entries: [mapping, source.positions, source.normals, streams.positions, streams.normals].map(
            (buffer, binding) => ({ binding, resource: { buffer } })
          ),
        });
        // Owner removal/cancellation can occur at each new asynchronous group preparation boundary.
        if (this._destroyed) {
          throw new Error('Native BANK retired during page preparation.');
        }
        signal?.throwIfAborted();
        referenceGroups.push({ group, count: data.length / 2 });
      }
      prepared = {
        physicalBank,
        encode: (encoder): void => {
          // Another page's binding preparation can yield after this page reserved its slot.
          if (this._destroyed) {
            throw new Error('Native BANK retired before page submission.');
          }
          signal?.throwIfAborted();
          this._encodeInstallation(encoder, result, bindings, referenceGroups);
        },
        settle,
      };
      return prepared;
    } finally {
      if (prepared === undefined) {
        settle(false);
      }
    }
  }

  private _encodeInstallation(
    encoder: GPUCommandEncoder,
    result: NativePage,
    bindings: GPUBindGroup,
    referenceGroups: readonly { readonly group: GPUBindGroup; readonly count: number }[]
  ): void {
    for (let phase = 0; phase < 2; phase++) {
      if (phase === 1 && result.data.referenceCount === 0) {
        break;
      }
      const pass = encoder.beginComputePass({
        label:
          scenePassDefinitions.resourceUpload.label +
          ' / native incremental ' +
          (phase === 0 ? 'independent' : 'references'),
      });
      pass.setPipeline(this._program.pipelines[phase]!.pipeline!);
      pass.setBindGroup(0, bindings);
      pass.dispatchWorkgroups(result.data.clusterCount);
      pass.end();
    }
    for (const copy of referenceGroups) {
      const pass = encoder.beginComputePass({
        label: scenePassDefinitions.resourceUpload.label + ' / native cross-BANK references',
      });
      pass.setPipeline(this._program.pipelines[2]!.pipeline!);
      pass.setBindGroup(0, copy.group);
      pass.dispatchWorkgroups(Math.ceil(copy.count / 256));
      pass.end();
    }
  }
  /** Prepare an immutable root/full diagnostic cut from already installed cluster-index spans.
   * @param cut Fixed accepted root/full selection; this is not dynamic SSE or runtime atomic-cut publication.
   * @returns A bounded cached index buffer borrowing stable BANK vertices.
   * @throws Missing complete coverage, retired owner or actual native copy/submission error.
   */
  createCut(cut: 'root' | 'full'): NativeBankCut {
    if (this.pool !== undefined && this.pool.banks.length > 1) {
      throw new Error(
        'Multi-BANK geometry must be consumed through physical ranges, not a single-buffer diagnostic cut.'
      );
    }
    if (this.pool !== undefined) {
      throw new Error('Resident BANKs use mapped draw ranges,not fixed diagnostic cuts.');
    }
    if (this._destroyed || this._installing) {
      throw new Error('Native BANK is not ready for cut preparation.');
    }
    const existing = this._cuts.get(cut);
    if (existing !== undefined) {
      return existing;
    }
    if (this._installed[0] === 0 || (cut === 'full' && this._installed.some((v) => v === 0))) {
      throw new Error('Native cut coverage is incomplete.');
    }
    const selected: number[] = [];
    let count = 0;
    const mask = cut === 'root' ? 9 : 4;
    const pageCount = cut === 'root' ? 1 : this.directory.pages.length;
    for (let page = 0; page < pageCount; page++) {
      const rows = this.directory.pages[page]!.clusters;
      if (rows instanceof Uint32Array) {
        for (let i = 0; i < rows.length; i += nativeLodClusterStride) {
          if ((rows[i + 2]! & mask) !== mask) {
            continue;
          }
          selected.push(rows[i + 4]!, rows[i + 1]!);
          count += rows[i + 1]! * 3;
        }
      } else {
        for (const row of rows) {
          if ((row.flags & mask) !== mask) {
            continue;
          }
          selected.push(row.indexBase, row.triangles);
          count += row.triangles * 3;
        }
      }
    }
    const indices = this._backend.createBufferResource({
      label: 'native ' + cut + ' cut',
      size: count * 4,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    try {
      const encoder = this._backend.createTextureWorkEncoder();
      let target = 0;
      for (let i = 0; i < selected.length; i += 2) {
        const source = selected[i]! * 4;
        const length = selected[i + 1]! * 12;
        encoder.copyBufferToBuffer(this.indices, source, indices, target, length);
        target += length;
      }
      this._backend.submitTextureWork(encoder);
      const result = { positions: this.positions, normals: this.normals, indices, indexCount: count };
      this._cuts.set(cut, result);
      return result;
    } catch (error) {
      this._backend.releaseBufferResource(indices);
      throw error;
    }
  }
  /**
   * @returns No value; consumers must retire before the BANK releases their borrowed vertices/cuts.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.residencyChanged = undefined;
    if (!this._installing) {
      this._dispose();
    }
  }
  /**
   * @internal Called synchronously by the shared pool before a released address is reused.
   * @param page Previously owned resource-local page.
   * @returns No value;revokes actual installation and selection availability.
   */
  retireNativePage(page: number): void {
    const owned = this.directory.pages[page]!;
    this._residentBytes -= owned.vertexCount * 24 + owned.triangleCount * 12;
    this._slots[page] = -1;
    if (this._installed[page] !== 0) {
      this._installed[page] = 0;
      this._pageBoxes.delete(page);
      this.residencyChanged?.(page, false);
    }
  }

  /** Protect the complete group, including installed dependencies, before any Resource work starts. */
  reserveDetailGroup(pages: readonly number[], allowViewGrowth = false): boolean {
    const extents = [];
    const retainedSlots: number[] = [];
    let bytes = 0;
    for (const page of pages) {
      const slot = this._slots[page]!;
      if (slot !== -1) {
        retainedSlots.push(slot);
        continue;
      }
      const record = this.directory.pages[page]!;
      const indices = record.triangleCount * 3;
      extents.push({
        page,
        vertices: record.vertexCount,
        indices,
        compactIndices: indices * this._placementCount,
      });
      bytes += record.vertexCount * 24 + indices * 4;
    }
    if (this._residentBytes + bytes > this._maximumResidentBytes) {
      return false;
    }
    const slots = this.pool!.reserveAvailableGroup(this, extents, retainedSlots, allowViewGrowth);
    if (slots === undefined) {
      return false;
    }
    for (const slot of retainedSlots) {
      this.pool!.pin(slot);
    }
    for (let i = 0; i < extents.length; i++) {
      this._slots[extents[i]!.page] = slots[i]!;
    }
    this._residentBytes += bytes;
    return true;
  }

  releaseDetailGroup(pages: readonly number[]): void {
    for (const page of pages) {
      const slot = this._slots[page]!;
      this.pool!.unpin(slot);
      if (this._installed[page] === 0) {
        this.pool!.release(slot);
      }
    }
  }

  retainDemandPage(page: number): void {
    this.pool!.pin(this._slots[page]!);
  }

  releaseDemandPage(page: number): void {
    this.pool!.unpin(this._slots[page]!);
  }
  /**
   * @internal Return one page only when no active/pending/root/transcode lifetime retains it.
   * @param page Resource-local identity.
   * @returns Whether real physical space was returned.
   */
  evict(page: number): boolean {
    const slot = this._slots[page]!;
    return this.pool !== undefined && slot !== -1 && this.pool.release(slot);
  }
  /**
   * @internal Transfer the successful install pin after the Scene has adopted page readiness.
   * @param page Actually accepted page;root retains its permanent coverage pin.
   * @returns No value;the handoff prevents capacity callbacks evicting before the awaiting caller can publish.
   */
  acknowledgeInstallation(page: number): void {
    if (this._publicationPins[page] !== 0) {
      this._publicationPins[page] = 0;
      this.pool!.unpin(this._slots[page]!);
    }
  }
  /**
   * @internal Map a prepared logical cut to physical spans and retain its actual pages once.
   * @param spans Logical firstIndex/count pairs.
   * @param count Valid span count.
   * @param output Reused physical span storage.
   * @param pages Reused cut lifetime mask,cleared by the caller after settlement.
   * @returns Number of physical merged spans;performs no GPU work.
   */
  retainRanges(
    spans: Uint32Array,
    count: number,
    output: Uint32Array,
    pages: Uint8Array,
    banks?: Uint8Array
  ): number {
    let written = 0;
    let end = -1;
    let previousBank = -1;
    for (let i = 0; i < count; i++) {
      let first = spans[i * 2]!;
      let remaining = spans[i * 2 + 1]!;
      for (let page = 0; page < this.directory.pages.length && remaining > 0; page++) {
        const p = this.directory.pages[page]!;
        const limit = p.indexBase + p.triangleCount * 3;
        if (first < p.indexBase || first >= limit) {
          continue;
        }
        const n = Math.min(remaining, limit - first);
        const slot = this._slots[page]!;
        const bank = this.pool!.state.bank[slot]!;
        const physical = this.pool!.state.indexBase[slot]! + first - p.indexBase;
        if (pages[page] === 0) {
          pages[page] = 1;
          this.pool!.pin(slot);
        }
        if (bank === previousBank && physical === end) {
          output[(written - 1) * 2 + 1] = output[(written - 1) * 2 + 1]! + n;
        } else {
          output[written * 2] = physical;
          output[written * 2 + 1] = n;
          if (banks !== undefined) {
            banks[written] = bank;
          }
          written++;
        }
        previousBank = bank;
        end = physical + n;
        first += n;
        remaining -= n;
      }
    }
    return written;
  }
  /**
   * @internal
   * @param pages One active/pending cut mask.
   * @returns No value;submitted older reads stay ordered before later installs on the same queue.
   */
  releaseRanges(pages: Uint8Array): void {
    for (let page = 0; page < pages.length; page++) {
      if (pages[page] !== 0) {
        this.pool!.unpin(this._slots[page]!);
        pages[page] = 0;
      }
    }
  }
  /**
   * @internal Retain a real pending page's GPU transcode ancestors,not its permanent drawing lifetime.
   * @param page Requested resource page.
   * @param mask Reused per-request dependency mask.
   * @returns False before acquiring any pin when an ancestor needs reinstallation.
   */
  retainDependencies(page: number, mask: Uint8Array): boolean {
    mask.fill(0);
    for (const p of this.directory.pages[page]!.dependencies) {
      mask[p] = 1;
    }
    for (let p = page - 1; p >= 0; p--) {
      if (mask[p] !== 0) {
        if (this._installed[p] === 0) {
          mask.fill(0);
          return false;
        }
        for (const dependency of this.directory.pages[p]!.dependencies) {
          mask[dependency] = 1;
        }
      }
    }
    for (let p = 0; p < mask.length; p++) {
      if (mask[p] !== 0) {
        this.pool!.pin(this._slots[p]!);
      }
    }
    return true;
  }
  /**
   * @returns Cold-only detached allocation diagnostics;normal frames never request this snapshot.
   */
  inspectResidency() {
    return {
      pooled: this.pool !== undefined,
      residentBytes: this._residentBytes,
      maximumResidentBytes: this._maximumResidentBytes,
      poolCapacityBytes: this.pool?.capacityBytes,
      usedVertices: this.pool?.state.usedVertices,
      usedIndices: this.pool?.state.usedIndices,
      pages: Array.from(this._slots, (slot, page) => ({
        page,
        slot,
        bank: slot === -1 ? undefined : this.pool?.state.bank[slot],
        installed: this._installed[page] !== 0,
        vertexBase: slot === -1 ? undefined : this.pool?.state.vertexBase[slot],
        indexBase: slot === -1 ? undefined : this.pool?.state.indexBase[slot],
        generation: slot === -1 ? undefined : this.pool?.state.generation[slot],
        pins: slot === -1 ? undefined : this.pool?.state.pins[slot],
      })),
    };
  }
  /**
   * @private Address conversion belongs to real page installation,not frame/draw loops.
   */
  private _logicalPage(address: number): number {
    for (let page = 0; page < this.directory.pages.length; page++) {
      const p = this.directory.pages[page]!;
      if (address >= p.vertexBase && address < p.vertexBase + p.vertexCount) {
        return page;
      }
    }
    throw new RangeError('Native reference address is outside the admitted directory.');
  }
  /**
   * @private Pending binding preparation must settle before releasing its dependency pins,root pin or shared shader leases.
   */
  private _dispose(): void {
    this._pageBoxes.clear();
    if (this._retired) {
      return;
    }
    this._retired = true;
    for (const cut of this._cuts.values()) {
      this._backend.releaseBufferResource(cut.indices);
    }
    this._cuts.clear();
    if (this.pool === undefined) {
      for (const buffer of [this.positions, this.normals, this.indices]) {
        this._backend.releaseBufferResource(buffer);
      }
      this._residentBytes = 0;
    } else {
      for (let page = 0; page < this._slots.length; page++) {
        this.acknowledgeInstallation(page);
      }
      if (this._installed[0] !== 0) {
        this.pool.unpin(this._slots[0]!);
      }
      for (let page = 0; page < this._slots.length; page++) {
        if (this._slots[page] !== -1) {
          this.pool.release(this._slots[page]!);
        }
      }
    }
    if (this._ownsProgram) {
      this._program.destroy();
    }
  }
}
