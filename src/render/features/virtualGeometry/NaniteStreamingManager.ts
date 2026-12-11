import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { GpuBufferPool, GpuBufferPoolStatistics } from '../../gpu/buffers/GpuBufferPool.js';
import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import { NativeGeometryPool } from './NativeGeometryPool.js';
import {
  NATIVE_RESIDENCY_MAXIMUM_SLOTS,
  NATIVE_STREAMING_GEOMETRY_MAX_BYTES,
} from '../../../shared/nanite/NativeProfileLimits.js';
import { nativeModelBufferManagerOptions } from './prepareNativeStorage.js';

const mib = 1024 * 1024;
const bankBytes = 32 * mib;
const maximumBanks = NATIVE_STREAMING_GEOMETRY_MAX_BYTES / bankBytes;

export interface NaniteRegistration {
  readonly geometry: NativeGeometryPool;
  readonly index: GpuBufferPool;
  release(): void;
}

/** Scene Worker owner of streamed MZTT cluster mappings and paired geometry streams. */
export class NaniteStreamingManager {
  private _geometry: NativeGeometryPool | undefined;
  private _index: GpuBufferPool | undefined;
  private _registrations = 0;
  private _rootRegistrations = 0;
  private _budget = 0;
  private _bytesPerBank = 0;

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _initialBytes = bankBytes,
    private readonly _indicesPerVertex: 2 | 3 = 3
  ) {}

  registerRoots(directories: readonly NativeLodDirectory[]): NaniteRegistration {
    let vertices = 0;
    let indices = 0;
    for (const directory of directories) {
      vertices += directory.vertexCount;
      indices += directory.indexCount;
    }
    // Root registrations fund enough paired capacity for whichever stream fills first.
    const bytesPerVertex = 24 + 4 * this._indicesPerVertex;
    const contribution =
      bankBytes *
      Math.max(1, Math.ceil((Math.max(vertices, indices / this._indicesPerVertex) * bytesPerVertex) / bankBytes));
    return this._register(contribution, true);
  }

  registerDetail(contribution = bankBytes): NaniteRegistration {
    return this._register(contribution, false);
  }

  private _register(contribution: number, root: boolean): NaniteRegistration {
    if (this._geometry === undefined) {
      const backend = this._backend;
      const buffers = backend.buffers ?? backend.initializeBufferManager(nativeModelBufferManagerOptions);
      const limits = backend.device.limits;
      const streamLimit = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
      const vertices = Math.min(
        Math.floor(bankBytes / (24 + 4 * this._indicesPerVertex)),
        Math.floor(streamLimit / 12)
      );
      const indices = Math.min(Math.floor((bankBytes - vertices * 24) / 4), Math.floor(streamLimit / 4));
      const bytes = vertices * 24 + indices * 4;
      const initialBanks = Math.min(maximumBanks, Math.ceil(this._initialBytes / bytes));
      const geometry = NativeGeometryPool.create(
        backend,
        vertices,
        indices,
        NATIVE_RESIDENCY_MAXIMUM_SLOTS,
        maximumBanks,
        initialBanks
      );
      try {
        this._index = buffers.createPool({
          label: 'Nanite streamed cluster index',
          bindingMode: 'range',
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          preferredBankBytes: 2 * mib,
          budgetBytes: 64 * mib,
          maximumAllocations: 64,
          allocationAlignment: limits.minStorageBufferOffsetAlignment,
        });
      } catch (error) {
        geometry.destroy();
        throw error;
      }
      this._geometry = geometry;
      this._bytesPerBank = bytes;
    }
    this._registrations++;
    if (root) {
      this._rootRegistrations++;
    }
    this._budget += contribution;
    this._updateAllowance();
    const geometry = this._geometry;
    let active = true;
    return {
      geometry,
      index: this._index!,
      release: () => {
        if (!active) {
          return;
        }
        active = false;
        this._registrations--;
        if (root) {
          this._rootRegistrations--;
        }
        this._budget -= contribution;
        if (this._registrations === 0) {
          geometry.destroy();
          this._index!.destroy();
          this._geometry = undefined;
          this._index = undefined;
        } else {
          this._updateAllowance();
        }
      },
    };
  }

  private _updateAllowance(): void {
    const pool = this._geometry!;
    // Registrations fund ordinary admission. BANKs borrowed by sustained view demand keep their addresses.
    pool.setBankAllowance(
      Math.min(maximumBanks, Math.max(pool.banks.length, Math.floor(this._budget / this._bytesPerBank)))
    );
  }

  notifyFrameSubmitted(): void {
    this._geometry?.notifyFrameSubmitted();
  }

  get diagnostics() {
    const pool = this._geometry;
    const index = {} as GpuBufferPoolStatistics;
    this._index?.readStatsInto(index);
    return {
      registrations: this._registrations,
      rootRegistrations: this._rootRegistrations,
      contributedBytes: this._budget,
      geometryBanks: pool?.banks.length ?? 0,
      geometryBackingBytes: pool?.capacityBytes ?? 0,
      geometryUsedBytes: pool === undefined ? 0 : pool.state.usedVertices * 24 + pool.state.usedIndices * 4,
      indexBanks: index.bankCount ?? 0,
      indexAllocations: index.allocationCount ?? 0,
      indexBackingBytes: index.backingBytes ?? 0,
      indexUsedBytes: index.requestedBytes ?? 0,
    };
  }
}
