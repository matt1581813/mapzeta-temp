import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuResourceReference } from '../../../gpu/GpuResourceRegistry.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type {
  GpuBufferAllocation,
  GpuBufferPool,
  BufferBindingWindow,
} from '../../../gpu/buffers/GpuBufferPool.js';

/** Fixed local-index-zero shader window, captured once before preparing its consumers. */
export interface CloudStorageWindow {
  readonly resource: GpuResourceReference<GPUBuffer>;
  readonly offset: number;
  readonly byteLength: number;
}
/** Caller-owned range allocation; this workspace pins it but never frees the caller's allocation. */
export interface CloudStorageAllocation {
  readonly pool: GpuBufferPool;
  readonly allocation: GpuBufferAllocation;
  readonly window?: BufferBindingWindow;
}

/** Input/output ownership for prepared cloud compute consumers; no encoder, scheduler or submission owner. */
export class CloudStorageWorkspace {
  private _consumers = 0;
  private _destroyed = false;
  /**
   * @private Capture complete storage only after both creation/admission steps succeed.
   */
  private constructor(
    readonly backend: WebGPUBackend,
    readonly input: CloudStorageWindow,
    readonly output: CloudStorageWindow,
    private readonly _backings: readonly ManagedBufferBacking[],
    private readonly _allocations: readonly {
      pool: GpuBufferPool;
      allocation: GpuBufferAllocation;
      resource: GpuResourceReference<GPUBuffer>;
    }[]
  ) {}

  /** Allocate exact fixed capacities from the existing Backend Manager, preserving other owners' budget.
   * @param backend Scene owner whose Manager was explicitly initialized.
   * @param options Diagnostic label and positive four-byte-aligned input/output capacities.
   * @returns Complete independent read/write storage; creation failure retires only its partial backing.
   * @throws Admission/native error; no implicit budget, truncation or direct-allocation fallback.
   */
  static create(
    backend: WebGPUBackend,
    options: { readonly label: string; readonly inputBytes: number; readonly outputBytes: number }
  ): CloudStorageWorkspace {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('Cloud storage requires an explicitly initialized Backend buffer manager.');
    }
    if (typeof options.label !== 'string') {
      throw new TypeError('Cloud storage label must be a string.');
    }
    _admitSize(backend, options.inputBytes);
    _admitSize(backend, options.outputBytes);
    const backings: ManagedBufferBacking[] = [];
    try {
      for (const [role, size, usage] of [
        ['input', options.inputBytes, GPUBufferUsage.COPY_DST],
        ['output', options.outputBytes, GPUBufferUsage.COPY_SRC],
      ] as const) {
        const backing = manager.tryCreateBacking({
          label: options.label + ' ' + role,
          size,
          usage: GPUBufferUsage.STORAGE | usage,
        });
        if (!('resource' in backing)) {
          throw new Error(`Cloud storage ${role} allocation rejected: ${backing.reason}.`);
        }
        backings.push(backing);
      }
      return new CloudStorageWorkspace(
        backend,
        Object.freeze({ resource: backings[0]!.resource, offset: 0, byteLength: options.inputBytes }),
        Object.freeze({ resource: backings[1]!.resource, offset: 0, byteLength: options.outputBytes }),
        backings,
        []
      );
    } catch (error) {
      for (const backing of backings) {
        manager.releaseBacking(backing);
      }
      throw error;
    }
  }

  /** Borrow two explicit Pool ranges, keeping local shader index zero and both allocation pins stable.
   * @param backend Sole Scene owner of both registered parent buffers.
   * @param input Read-only shader source; parent must also support queue upload.
   * @param output Shader destination; parent must also support copy/readback.
   * @returns A workspace holding pins until all readers retire and the current encoder settles.
   * @throws Error for foreign/inactive resources, incompatible ranges/usages or the same read/write parent.
   */
  static borrow(
    backend: WebGPUBackend,
    input: CloudStorageAllocation,
    output: CloudStorageAllocation
  ): CloudStorageWorkspace {
    const source = _range(backend, input, GPUBufferUsage.COPY_DST);
    const destination = _range(backend, output, GPUBufferUsage.COPY_SRC);
    // This consumer has separate read-only and writable roles in one dispatch. Keep their native parents independent.
    if (source.resource === destination.resource) {
      throw new Error('Cloud input/output require distinct storage parents.');
    }
    input.pool.pin(input.allocation);
    try {
      output.pool.pin(output.allocation);
    } catch (error) {
      input.pool.unpin(input.allocation);
      throw error;
    }
    // Capture ownership, not the caller's mutable options/window object.
    return new CloudStorageWorkspace(
      backend,
      source,
      destination,
      [],
      [
        { pool: input.pool, allocation: input.allocation, resource: source.resource },
        { pool: output.pool, allocation: output.allocation, resource: destination.resource },
      ]
    );
  }

  /**
   * @internal Retain before the first async shader preparation so owner destruction cannot race it.
   * @param backend Actual consumer Backend.
   * @returns No value; one consumer lifetime is retained.
   * @throws Error for different ownership or retired storage/device.
   */
  retain(backend: WebGPUBackend): void {
    if (
      backend !== this.backend ||
      this._destroyed ||
      !this.input.resource.live ||
      !this.output.resource.live
    ) {
      throw new Error('Cloud storage is retired or belongs to another Backend.');
    }
    this._consumers++;
  }
  /**
   * @internal Release exactly one successfully retained consumer, including failed async preparation.
   * @returns No value; resource retirement remains the workspace owner's responsibility.
   */
  release(): void {
    this._consumers--;
  }

  /** Retire storage after consumers; borrowed allocations return to their original owner without being freed.
   * @returns No value; dedicated backing uses existing encoder-safe Backend retirement.
   * @throws Error while a consumer still exists or a borrowed range may be referenced by an open encoder.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    if (this._consumers !== 0) {
      throw new Error('Retire cloud kernels before destroying their storage workspace.');
    }
    // Parent retirement can defer destroy; subrange reuse cannot. Keep pins until the actual encoder settles.
    if (this._allocations.length !== 0 && this.backend.textureFrameActive) {
      throw new Error('Settle the active encoder before releasing cloud storage allocation pins.');
    }
    this._destroyed = true;
    if (!this.backend.destroyed) {
      for (const backing of this._backings) {
        this.backend.buffers!.releaseBacking(backing);
      }
      // Device invalidation may already have revoked Pool handles; no address can be reused on that device.
      for (const loan of this._allocations) {
        if (loan.resource.live) {
          loan.pool.unpin(loan.allocation);
        }
      }
    }
  }
}

/**
 * @private
 * @param backend Actual limits.
 * @param bytes Exact capacity.
 * @returns No value.
 * @throws RangeError for an invalid full binding.
 */
function _admitSize(backend: WebGPUBackend, bytes: number): void {
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 4 ||
    bytes % 4 !== 0 ||
    bytes > backend.device.limits.maxStorageBufferBindingSize
  ) {
    throw new RangeError(
      'Cloud storage size must be a positive four-byte multiple within the device binding limit.'
    );
  }
}

/**
 * @private Prepare once using Pool admission, then prove same-device ownership and cloud-specific read/write usage.
 * @param backend Consumer owner.
 * @param loan Explicit range.
 * @param usage Upload/readback usage in addition to STORAGE.
 * @returns Immutable fixed window; a supplied dynamic offset is folded into this prepared static binding.
 * @throws Error for invalid windows, foreign resources, missing usage or logical padding exposure.
 */
function _range(
  backend: WebGPUBackend,
  loan: CloudStorageAllocation,
  usage: GPUBufferUsageFlags
): CloudStorageWindow {
  const binding = loan.pool.prepareBinding(loan.allocation, loan.window ?? {});
  backend.resources.resolve(binding.resource);
  if ((binding.resource.usage & usage) !== usage || binding.dataByteLength !== binding.byteLength) {
    throw new Error('Cloud storage range has incompatible usage or includes logical padding.');
  }
  return Object.freeze({
    resource: binding.resource,
    offset: binding.offset + binding.dynamicOffset,
    byteLength: binding.byteLength,
  });
}
