import type { GpuResourceReference, GpuResourceRegistry } from '../GpuResourceRegistry.js';
import { GpuBufferPool } from './GpuBufferPool.js';
import type { GpuBufferPoolProfile } from './GpuBufferPool.js';

/** Explicit budget and bounded backing metadata for one Backend/device lifetime. */
export interface GpuBufferManagerOptions {
  /** Positive safe integer budget in bytes, including pending and retiring backing. */
  readonly budgetBytes: number;
  /** Maximum backing records, including pending creation, in 1..4096. */
  readonly maximumBackings: number;
  /** Maximum active Pool registrations; defaults to the admitted maximumBackings. */
  readonly maximumPools?: number;
}

/** Stable manager-owned handle using the existing Registry's native resource identity. */
export interface ManagedBufferBacking {
  /** Native resource is borrowed only while live; logical retirement clears resource.resource. */
  readonly resource: GpuResourceReference<GPUBuffer>;
}

/** Capacity rejection before any native allocation is attempted. */
export type BufferBackingFailure =
  | { readonly reason: 'request-too-large'; readonly requestedBytes: number; readonly maximumBytes: number }
  | { readonly reason: 'budget-exhausted'; readonly requestedBytes: number; readonly remainingBytes: number }
  | { readonly reason: 'metadata-exhausted'; readonly maximumBackings: number };

/** Caller-owned statistics for this manager's backing only, not whole-scene GPU memory. */
export interface GpuBufferManagerStatistics {
  budgetBytes: number;
  /** All created, not yet actually destroyed backing, including the retiring subset. */
  backingBytes: number;
  pendingCreateReservedBytes: number;
  /** backingBytes plus pendingCreateReservedBytes. */
  budgetChargedBytes: number;
  retiringBackingBytes: number;
  backingCount: number;
  pendingCreateCount: number;
  retiringBackingCount: number;
  peakBudgetChargedBytes: number;
  /** Initial device lifetime retained by this manager, even after invalidation. */
  deviceGeneration: number;
  active: boolean;
}

/** Existing Backend factory/retirement port; the manager creates no Registry or native resources directly. */
export interface GpuBufferBackingOwner {
  readonly device: {
    readonly limits: {
      readonly maxBufferSize: number;
      readonly maxStorageBufferBindingSize: number;
      readonly minStorageBufferOffsetAlignment: number;
    };
  };
  readonly deviceGeneration: number;
  readonly resources: Pick<GpuResourceRegistry, 'get'>;
  /** Create and register one buffer using the sole Backend-owned device. */
  createBufferResource(descriptor: GPUBufferDescriptor): GPUBuffer;
  /** Retire through the existing encoder-safe Backend resource lifecycle. */
  releaseBufferResource(buffer: GPUBuffer): void;
}

/** One finite record retained until actual Backend destruction of its native buffer. */
interface BackingRecord {
  readonly backing: ManagedBufferBacking;
  readonly byteLength: number;
  retiring: boolean;
  readonly pool: GpuBufferPool | undefined;
}

/** Dedicated backing admission and accounting, sharing the Backend's Registry and retirement transaction. */
export class GpuBufferManager {
  readonly budgetBytes: number;
  readonly maximumBackings: number;
  readonly maximumPools: number;
  readonly deviceGeneration: number;
  private readonly _owner: GpuBufferBackingOwner;
  private readonly _maximumBufferBytes: number;
  private readonly _byHandle = new Map<ManagedBufferBacking, GPUBuffer>();
  private readonly _byBuffer = new Map<GPUBuffer, BackingRecord>();
  private _backingBytes = 0;
  private _pendingCreateReservedBytes = 0;
  private _pendingCreateCount = 0;
  private _retiringBackingBytes = 0;
  private _retiringBackingCount = 0;
  private _peakBudgetChargedBytes = 0;
  private _active = true;
  private readonly _pools = new Set<GpuBufferPool>();
  private _nextPoolId = 1;

  /** Slots still available for a synchronous group of native backing allocations. */
  get availableBackingSlots(): number {
    return this.maximumBackings - this._byBuffer.size - this._pendingCreateCount;
  }

  /**
   * Admit explicit limits once, without creating any backing.
   * @param owner Actual Backend's native factory, Registry and retirement port.
   * Modification: Codex,2026-11-15;admit bounded optional Pool ownership without changing backing statistics.
   * @param options Byte budget and maximumBackings in 1..4096; optional maximumPools defaults to maximumBackings.
   * @throws {TypeError} A configured field is not numeric.
   * @throws {RangeError} Budget is not positive/safe or the record bound is outside 1..4096.
   */
  constructor(owner: GpuBufferBackingOwner, options: GpuBufferManagerOptions) {
    const { budgetBytes, maximumBackings, maximumPools = maximumBackings } = options;
    if (
      typeof budgetBytes !== 'number' ||
      typeof maximumBackings !== 'number' ||
      typeof maximumPools !== 'number'
    ) {
      throw new TypeError('Buffer manager budget and maximumBackings must be numbers.');
    }
    if (
      !Number.isSafeInteger(budgetBytes) ||
      budgetBytes < 1 ||
      !Number.isInteger(maximumBackings) ||
      maximumBackings < 1 ||
      maximumBackings > 4096 ||
      !Number.isInteger(maximumPools) ||
      maximumPools < 1 ||
      maximumPools > 4096
    ) {
      throw new RangeError('Invalid buffer manager budget or backing limit.');
    }
    this.budgetBytes = budgetBytes;
    this.maximumBackings = maximumBackings;
    this.maximumPools = maximumPools;
    this.deviceGeneration = owner.deviceGeneration;
    this._maximumBufferBytes = owner.device.limits.maxBufferSize;
    this._owner = owner;
  }

  /**
   * @returns Current active Pool registrations; invalidation removes inactive registrations.
   */
  get poolCount(): number {
    return this._pools.size;
  }

  /**
   * Admit a storage Pool profile without creating any native backing.
   * @param profile Fixed BANK capacity, budget, layout alignment and binding mode.
   * @returns This manager's registered active Pool.
   * @throws Error for an inactive device; TypeError/RangeError for invalid profile or Pool limit.
   */
  createPool(profile: GpuBufferPoolProfile): GpuBufferPool {
    if (!this._active) {
      throw new Error('GPU buffer manager device is inactive.');
    }
    if (this._pools.size === this.maximumPools) {
      throw new RangeError('GPU buffer manager Pool limit reached.');
    }
    const pool = new GpuBufferPool(this, this._nextPoolId, profile, this._owner.device.limits);
    this._nextPoolId++;
    this._pools.add(pool);
    return pool;
  }

  /**
   * @internal
   * @param pool Retiring/inactive local Pool.
   * @returns No value; already detached registrations are allowed.
   */
  unregisterPool(pool: GpuBufferPool): void {
    this._pools.delete(pool);
  }

  /**
   * @internal Create one BANK using a profile descriptor already admitted by its Pool.
   * @param pool Direct owner receiving backing retirement/destruction transitions.
   * @param descriptor Stable admitted BANK descriptor, not external input.
   * @returns Existing backing result and budget/metadata failures, without a second normalization pass.
   * @throws The original synchronous native error or inactive-device error.
   */
  tryCreatePoolBacking(
    pool: GpuBufferPool,
    descriptor: GPUBufferDescriptor
  ): ManagedBufferBacking | BufferBackingFailure {
    if (!this._active) {
      throw new Error('GPU buffer manager device is inactive.');
    }
    return this._tryCreateBacking(descriptor, pool);
  }

  /**
   * Create exact-size backing after device, metadata and budget admission.
   * @param descriptor Byte size, legal nonzero usage, optional mappedAtCreation and string label.
   * @returns A stable Registry-backed handle, or request-too-large/metadata-exhausted/budget-exhausted.
   * @throws {TypeError} A descriptor field has an invalid type.
   * @throws {RangeError} Size, usage combination or mapped-at-creation alignment is invalid.
   * @throws {Error} This device lifetime is inactive; native creation errors retain their original identity.
   */
  tryCreateBacking(descriptor: GPUBufferDescriptor): ManagedBufferBacking | BufferBackingFailure {
    if (!this._active) {
      throw new Error('GPU buffer manager device is inactive.');
    }
    const admitted = _captureDescriptor(descriptor);
    return this._tryCreateBacking(admitted, undefined);
  }

  /**
   * @private Share the accepted backing reservation/creation algorithm across dedicated and Pool owners.
   * @param admitted Descriptor admitted at the external creation or Pool profile boundary.
   * @param pool Pool owner, or undefined for dedicated backing.
   * @returns A registered backing or the original admission failure.
   * @throws Original native errors; finally rolls back only this request's pending reservation.
   */
  private _tryCreateBacking(
    admitted: GPUBufferDescriptor,
    pool: GpuBufferPool | undefined
  ): ManagedBufferBacking | BufferBackingFailure {
    const byteLength = admitted.size;
    if (byteLength > this._maximumBufferBytes) {
      return {
        reason: 'request-too-large',
        requestedBytes: byteLength,
        maximumBytes: this._maximumBufferBytes,
      };
    }
    if (this._byBuffer.size + this._pendingCreateCount >= this.maximumBackings) {
      return { reason: 'metadata-exhausted', maximumBackings: this.maximumBackings };
    }
    // Subtract existing charges before comparing; a sum of two safe sizes can exceed the safe integer range.
    const remainingBytes = this.budgetBytes - this._backingBytes - this._pendingCreateReservedBytes;
    if (byteLength > remainingBytes) {
      return { reason: 'budget-exhausted', requestedBytes: byteLength, remainingBytes };
    }

    this._pendingCreateReservedBytes += byteLength;
    this._pendingCreateCount++;
    this._peakBudgetChargedBytes = Math.max(
      this._peakBudgetChargedBytes,
      this._backingBytes + this._pendingCreateReservedBytes
    );
    try {
      const buffer = this._owner.createBufferResource(admitted);
      const resource = this._owner.resources.get(buffer)! as GpuResourceReference<GPUBuffer>;
      const backing = Object.freeze({ resource });
      this._byHandle.set(backing, buffer);
      this._byBuffer.set(buffer, { backing, byteLength, retiring: false, pool });
      this._backingBytes += byteLength;
      return backing;
    } finally {
      // Native synchronous errors propagate unchanged; only this request's reservation is rolled back.
      this._pendingCreateReservedBytes -= byteLength;
      this._pendingCreateCount--;
    }
  }

  /**
   * Retire this manager's live handle through its original Backend.
   * @param backing Exact handle returned by this manager, not a copy or previously retired handle.
   * @returns No value; active encoders keep the native backing charged until actual destruction.
   * @throws {Error} backing is foreign, forged or already logically retired.
   */
  releaseBacking(backing: ManagedBufferBacking): void {
    const buffer = this._byHandle.get(backing);
    if (buffer === undefined) {
      throw new Error('Buffer backing is retired or belongs to another manager.');
    }
    this._owner.releaseBufferResource(buffer);
  }

  /**
   * Read only this manager's accounting without creating a snapshot or scanning records.
   * @param target Caller-owned byte/count statistics; all fields are overwritten in place.
   * @returns No value; the same caller container can be reused after every lifecycle transition.
   */
  readStatsInto(target: GpuBufferManagerStatistics): void {
    target.budgetBytes = this.budgetBytes;
    target.backingBytes = this._backingBytes;
    target.pendingCreateReservedBytes = this._pendingCreateReservedBytes;
    target.budgetChargedBytes = this._backingBytes + this._pendingCreateReservedBytes;
    target.retiringBackingBytes = this._retiringBackingBytes;
    target.backingCount = this._byBuffer.size;
    target.pendingCreateCount = this._pendingCreateCount;
    target.retiringBackingCount = this._retiringBackingCount;
    target.peakBudgetChargedBytes = this._peakBudgetChargedBytes;
    target.deviceGeneration = this.deviceGeneration;
    target.active = this._active;
  }

  /**
   * @internal Observe the Backend's logical retirement, including release through its ordinary API.
   * Modification: Codex,2026-11-15;forward the direct cold transition to a backing's Pool owner.
   * @param buffer Actual retiring buffer; unmanaged buffers do not belong to this budget.
   * @returns No value; revoke the handle and count the still-charged retiring subset.
   */
  notifyBackingRetired(buffer: GPUBuffer): void {
    const record = this._byBuffer.get(buffer);
    if (record === undefined) {
      return;
    }
    this._byHandle.delete(record.backing);
    record.retiring = true;
    this._retiringBackingBytes += record.byteLength;
    this._retiringBackingCount++;
    record.pool?.notifyBackingRetired(record.backing);
  }

  /**
   * @internal Settle accounting only after the Backend actually called native destroy.
   * Modification: Codex,2026-11-15;settle Pool records through the same actual native destruction.
   * @param buffer Actual destroyed buffer; unmanaged buffers require no manager accounting.
   * @returns No value; remove its finite record and deduct its charge exactly once.
   */
  notifyBackingDestroyed(buffer: GPUBuffer): void {
    const record = this._byBuffer.get(buffer);
    if (record === undefined) {
      return;
    }
    this._byHandle.delete(record.backing);
    this._byBuffer.delete(buffer);
    this._backingBytes -= record.byteLength;
    if (record.retiring) {
      this._retiringBackingBytes -= record.byteLength;
      this._retiringBackingCount--;
    }
    record.pool?.notifyBackingDestroyed(record.backing);
  }

  /**
   * @internal Stop new backing creation at actual device invalidation.
   * Modification: Codex,2026-11-15;detach inactive Pools;finite backing owner records still receive later destruction.
   * @returns No value; old charges remain until native destruction.
   */
  invalidateDevice(): void {
    this._active = false;
    for (const pool of this._pools) {
      pool.invalidateDevice();
    }
    this._pools.clear();
  }
}

/**
 * @private Admit and capture only the native descriptor fields owned by this creation boundary.
 * @param descriptor Native size/usage, optional boolean mappedAtCreation and string label.
 * @returns An admitted descriptor containing exact bytes and usage, without rounding or binding-window policy.
 * @throws {TypeError} A descriptor field has an invalid type.
 * @throws {RangeError} Size, usage flags/mapping combination or mapped size is invalid.
 */
function _captureDescriptor(descriptor: GPUBufferDescriptor): GPUBufferDescriptor {
  const { size, usage, mappedAtCreation, label } = descriptor;
  if (
    typeof size !== 'number' ||
    typeof usage !== 'number' ||
    (mappedAtCreation !== undefined && typeof mappedAtCreation !== 'boolean') ||
    (label !== undefined && typeof label !== 'string')
  ) {
    throw new TypeError('Invalid GPU buffer descriptor field type.');
  }
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError('GPU buffer size must be a positive safe integer.');
  }
  // WebGPU defines ten contiguous usage bits, MAP_READ through QUERY_RESOLVE; reject wider integers before bitwise operations.
  if (!Number.isInteger(usage) || usage < 1 || usage > 0x03ff) {
    throw new RangeError('Invalid GPU buffer usage flags.');
  }
  if (
    (usage & GPUBufferUsage.MAP_READ) !== 0 &&
    (usage & ~(GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST)) !== 0
  ) {
    throw new RangeError('MAP_READ buffer usage may only include COPY_DST.');
  }
  if (
    (usage & GPUBufferUsage.MAP_WRITE) !== 0 &&
    (usage & ~(GPUBufferUsage.MAP_WRITE | GPUBufferUsage.COPY_SRC)) !== 0
  ) {
    throw new RangeError('MAP_WRITE buffer usage may only include COPY_SRC.');
  }
  if (mappedAtCreation === true && size % 4 !== 0) {
    throw new RangeError('Mapped-at-creation size must be a multiple of four bytes.');
  }
  const admitted: GPUBufferDescriptor = { size, usage };
  if (mappedAtCreation !== undefined) {
    admitted.mappedAtCreation = mappedAtCreation;
  }
  if (label !== undefined) {
    admitted.label = label;
  }
  return admitted;
}
