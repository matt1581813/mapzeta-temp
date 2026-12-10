import { BufferRangeAllocator } from './BufferRangeAllocator.js';
import type { BufferRange, BufferRangeStatistics } from './BufferRangeAllocator.js';
import type { GpuBufferManager, ManagedBufferBacking } from './GpuBufferManager.js';
import type { GpuResourceReference } from '../GpuResourceRegistry.js';

/** Immutable storage layout and fixed BANK policy admitted when a Pool is created. */
export interface GpuBufferPoolProfile {
  readonly label: string;
  readonly usage: GPUBufferUsageFlags;
  /** Optional internal tuning hint. Ordinary callers supply logical byte budgets;actual device limits choose the backing size. */
  readonly preferredBankBytes?: number;
  readonly budgetBytes: number;
  readonly maximumAllocations: number;
  readonly allocationAlignment: number;
  readonly bindingMode: 'whole-bank' | 'range';
  readonly minimumBindingSize?: number;
}

/** Exact Scene-local allocation identity; byteLength is logical data, excluding physical padding. */
export interface GpuBufferAllocation {
  readonly poolId: number;
  readonly slot: number;
  readonly generation: number;
  readonly byteLength: number;
}

/** Range-mode window in bytes, relative to this allocation's physical starting address. */
export interface BufferBindingWindow {
  readonly offset?: number;
  readonly byteLength?: number;
  readonly dynamicOffset?: number;
}

/** Native binding preparation only; the existing binding/layout owner creates the BindGroup. */
export interface PreparedPoolBufferBinding {
  readonly resource: GpuResourceReference<GPUBuffer>;
  readonly bankId: number;
  readonly offset: number;
  readonly byteLength: number;
  readonly dynamicOffset: number;
  readonly dataOffset: number;
  readonly dataByteLength: number;
}

/** Admission failure before publishing a handle or consuming its generation. */
export type BufferPoolFailure =
  | {
      readonly reason: 'request-too-large';
      readonly scope: 'pool' | 'manager';
      readonly requestedBytes: number;
      readonly maximumBytes: number;
    }
  | { readonly reason: 'metadata-exhausted'; readonly scope: 'pool'; readonly maximumAllocations: number }
  | { readonly reason: 'metadata-exhausted'; readonly scope: 'manager'; readonly maximumBackings: number }
  | {
      readonly reason: 'budget-exhausted';
      readonly scope: 'pool' | 'manager';
      readonly requestedBytes: number;
      readonly requiredBackingBytes: number;
      readonly remainingBytes: number;
    }
  | {
      readonly reason: 'fragmented';
      readonly scope: 'pool' | 'manager';
      readonly requestedBytes: number;
      readonly reservedBytes: number;
      readonly requiredBackingBytes: number;
      readonly remainingBytes: number;
      readonly totalFreeBytes: number;
      readonly largestAllocatableBytes: number;
    };

/** Caller-owned diagnostics; backing totals include BANKs awaiting actual native destruction. */
export interface GpuBufferPoolStatistics {
  poolId: number;
  active: boolean;
  effectiveBankBytes: number;
  bankCount: number;
  retiringBankCount: number;
  backingBytes: number;
  pendingCreateReservedBytes: number;
  budgetChargedBytes: number;
  retiringBackingBytes: number;
  allocationCount: number;
  requestedBytes: number;
  reservedBytes: number;
  pinnedAllocationCount: number;
  totalFreeBytes: number;
  largestFreeRangeBytes: number;
  largestAllocatableBytes: number;
}

/** Actual immutable device limits supplied by the owning Manager at profile admission. */
export interface GpuBufferPoolDeviceLimits {
  readonly maxBufferSize: number;
  readonly maxStorageBufferBindingSize: number;
  readonly minStorageBufferOffsetAlignment: number;
}

/** A fixed physical backing and its already-admitted numerical range allocator. */
interface Bank {
  readonly id: number;
  readonly backing: ManagedBufferBacking;
  readonly ranges: BufferRangeAllocator;
  retirementRequested: boolean;
  retiring: boolean;
}

/** Bounded storage suballocation with explicit pins, exact handles and fixed-size BANKs. */
export class GpuBufferPool {
  readonly poolId: number;
  readonly effectiveBankBytes: number;
  readonly effectiveAllocationAlignment: number;
  private readonly _manager: GpuBufferManager;
  private readonly _budgetBytes: number;
  private readonly _maximumAllocations: number;
  private readonly _bindingMode: 'whole-bank' | 'range';
  private readonly _minimumBindingSize: number;
  private readonly _maximumBindingBytes: number;
  private readonly _storageOffsetAlignment: number;
  private readonly _descriptor: GPUBufferDescriptor;
  private readonly _banks = new Map<ManagedBufferBacking, Bank>();
  private readonly _handles: (GpuBufferAllocation | undefined)[];
  private readonly _slotBanks: (Bank | undefined)[];
  private readonly _localSlots: Uint8Array;
  private readonly _generations: Float64Array;
  private readonly _pins: Uint16Array;
  private readonly _range: BufferRange = { offset: 0, byteLength: 0 };
  private readonly _rangeStats: BufferRangeStatistics = {
    capacityBytes: 0,
    allocatedBytes: 0,
    freeBytes: 0,
    allocationCount: 0,
    largestFreeRangeBytes: 0,
    largestAllocatableBytes: 0,
  };
  private _nextBankId = 1;
  private _active = true;
  private _destroyed = false;
  private _backingBytes = 0;
  private _pendingCreateReservedBytes = 0;
  private _retiringBackingBytes = 0;
  private _retiringBankCount = 0;
  private _allocationCount = 0;
  private _requestedBytes = 0;
  private _reservedBytes = 0;
  private _pinnedAllocationCount = 0;

  /**
   * @internal Admit a fixed storage profile, then allocate only bounded CPU metadata.
   * @param manager Sole backing owner and budget authority.
   * @param poolId Manager-local monotonic identity assigned only after valid profile admission.
   * @param profile Byte budgets, storage usage, alignment and binding-mode contract.
   * @param limits Actual device creation/storage limits; no adapter or guessed limits are used.
   * @throws TypeError/RangeError for invalid profile or unrepresentable alignment/capacity.
   */
  constructor(
    manager: GpuBufferManager,
    poolId: number,
    profile: GpuBufferPoolProfile,
    limits: GpuBufferPoolDeviceLimits
  ) {
    const {
      label,
      usage,
      budgetBytes,
      preferredBankBytes = budgetBytes,
      maximumAllocations,
      allocationAlignment,
      bindingMode,
      minimumBindingSize = 0,
    } = profile;
    if (
      typeof label !== 'string' ||
      typeof usage !== 'number' ||
      typeof preferredBankBytes !== 'number' ||
      typeof budgetBytes !== 'number' ||
      typeof maximumAllocations !== 'number' ||
      typeof allocationAlignment !== 'number' ||
      typeof minimumBindingSize !== 'number' ||
      (bindingMode !== 'whole-bank' && bindingMode !== 'range')
    ) {
      throw new TypeError('Invalid storage Pool profile field type or binding mode.');
    }
    if (
      !Number.isSafeInteger(preferredBankBytes) ||
      preferredBankBytes < 1 ||
      !Number.isSafeInteger(budgetBytes) ||
      budgetBytes < 1 ||
      !Number.isSafeInteger(allocationAlignment) ||
      allocationAlignment < 1 ||
      !Number.isInteger(maximumAllocations) ||
      maximumAllocations < 1 ||
      maximumAllocations > 64 ||
      !Number.isSafeInteger(minimumBindingSize) ||
      minimumBindingSize < 0 ||
      minimumBindingSize % 4 !== 0 ||
      !Number.isInteger(usage) ||
      usage < 1 ||
      usage > 0x03ff ||
      (usage & GPUBufferUsage.STORAGE) === 0 ||
      (usage & (GPUBufferUsage.MAP_READ | GPUBufferUsage.MAP_WRITE)) !== 0
    ) {
      throw new RangeError('Invalid storage Pool capacity, alignment, usage or binding minimum.');
    }
    const maximum = Math.min(
      preferredBankBytes,
      budgetBytes,
      manager.budgetBytes,
      limits.maxBufferSize,
      bindingMode === 'whole-bank' ? limits.maxStorageBufferBindingSize : Infinity
    );
    const bankBytes = maximum - (maximum % 4);
    if (bankBytes < 4 || minimumBindingSize > Math.min(bankBytes, limits.maxStorageBufferBindingSize)) {
      throw new RangeError('Storage Pool has no legal BANK or minimum binding window.');
    }
    let alignment = _lcm(allocationAlignment, 4);
    if (bindingMode === 'range') {
      alignment = _lcm(alignment, limits.minStorageBufferOffsetAlignment);
    }
    this._manager = manager;
    this.poolId = poolId;
    this.effectiveBankBytes = bankBytes;
    this.effectiveAllocationAlignment = alignment;
    this._budgetBytes = budgetBytes;
    this._maximumAllocations = maximumAllocations;
    this._bindingMode = bindingMode;
    this._minimumBindingSize = minimumBindingSize;
    this._maximumBindingBytes = limits.maxStorageBufferBindingSize;
    this._storageOffsetAlignment = limits.minStorageBufferOffsetAlignment;
    this._descriptor = Object.freeze({ label, size: bankBytes, usage });
    this._handles = new Array(maximumAllocations);
    this._slotBanks = new Array(maximumAllocations);
    this._localSlots = new Uint8Array(maximumAllocations);
    this._generations = new Float64Array(maximumAllocations);
    this._pins = new Uint16Array(maximumAllocations);
  }

  /**
   * Reserve ceil4(byteLength) physical bytes in the first usable BANK, or create one fixed BANK.
   * @param byteLength Positive safe integer logical byte length, excluding padding.
   * @returns A frozen exact allocation handle or a scoped capacity/metadata/budget/fragmentation failure.
   * @throws TypeError/RangeError for invalid request; Error for inactive Pool or original native creation failure.
   */
  tryAllocate(byteLength: number): GpuBufferAllocation | BufferPoolFailure {
    this._requireActive();
    if (typeof byteLength !== 'number') {
      throw new TypeError('Pool allocation byteLength must be numeric.');
    }
    if (!Number.isSafeInteger(byteLength) || byteLength < 1) {
      throw new RangeError('Pool allocation byteLength must be positive and safe.');
    }
    const padding = (4 - (byteLength % 4)) % 4;
    if (byteLength > this.effectiveBankBytes || padding > this.effectiveBankBytes - byteLength) {
      return {
        reason: 'request-too-large',
        scope: 'pool',
        requestedBytes: byteLength,
        maximumBytes: this.effectiveBankBytes,
      };
    }
    const reservedBytes = byteLength + padding;
    let slot = 0;
    // Exhausted safe-integer generations permanently remove a free slot from reuse.
    while (
      slot < this._maximumAllocations &&
      (this._handles[slot] !== undefined || this._generations[slot] === Number.MAX_SAFE_INTEGER)
    ) {
      slot++;
    }
    if (slot === this._maximumAllocations) {
      return { reason: 'metadata-exhausted', scope: 'pool', maximumAllocations: this._maximumAllocations };
    }
    for (const bank of this._banks.values()) {
      if (bank.retiring) {
        continue;
      }
      const localSlot = bank.ranges.tryAllocate(reservedBytes);
      if (localSlot >= 0) {
        return this._publish(slot, bank, localSlot, byteLength, reservedBytes);
      }
    }

    const remainingBytes = this._budgetBytes - this._backingBytes - this._pendingCreateReservedBytes;
    if (this.effectiveBankBytes > remainingBytes) {
      return this._budgetFailure('pool', byteLength, reservedBytes, remainingBytes);
    }
    this._pendingCreateReservedBytes += this.effectiveBankBytes;
    try {
      const backing = this._manager.tryCreatePoolBacking(this, this._descriptor);
      if (!('resource' in backing)) {
        if (backing.reason === 'metadata-exhausted') {
          return { reason: backing.reason, scope: 'manager', maximumBackings: backing.maximumBackings };
        }
        if (backing.reason === 'request-too-large') {
          return { ...backing, scope: 'manager' };
        }
        return this._budgetFailure('manager', byteLength, reservedBytes, backing.remainingBytes);
      }
      const bank: Bank = {
        id: this._nextBankId++,
        backing,
        ranges: new BufferRangeAllocator(
          this.effectiveBankBytes,
          this._maximumAllocations,
          this.effectiveAllocationAlignment
        ),
        retirementRequested: false,
        retiring: false,
      };
      this._banks.set(backing, bank);
      this._backingBytes += this.effectiveBankBytes;
      return this._publish(slot, bank, bank.ranges.tryAllocate(reservedBytes), byteLength, reservedBytes);
    } finally {
      this._pendingCreateReservedBytes -= this.effectiveBankBytes;
    }
  }

  /**
   * Retain a real owner of an allocation before publishing/using its prepared packet.
   * @param handle Exact live allocation identity from this active Pool.
   * @returns No value; the pin count is bounded at 65535.
   * @throws Error for inactive/foreign/stale identity; RangeError for pin overflow.
   */
  pin(handle: GpuBufferAllocation): void {
    this._requireActive();
    const slot = this._resolve(handle);
    const count = this._pins[slot]!;
    if (count === 65535) {
      throw new RangeError('Pool allocation pin count overflow.');
    }
    if (count === 0) {
      this._pinnedAllocationCount++;
    }
    this._pins[slot] = count + 1;
  }

  /**
   * Release one owner after its existing submit/discard lifecycle has settled.
   * @param handle Exact still-live identity; cleanup remains allowed after Pool invalidation.
   * @returns No value; removes one pin without freeing the allocation.
   * @throws Error for foreign/stale identity; RangeError when no matching pin exists.
   */
  unpin(handle: GpuBufferAllocation): void {
    const slot = this._resolve(handle);
    const count = this._pins[slot]!;
    if (count === 0) {
      throw new RangeError('Pool allocation has no pin to release.');
    }
    this._pins[slot] = count - 1;
    if (count === 1) {
      this._pinnedAllocationCount--;
    }
  }

  /**
   * Free an unpinned allocation after the caller has revoked packets and settled encoder ownership.
   * @param handle Exact live identity; stale/forged/foreign handles cannot free a reused slot.
   * @returns False while pinned, or true after returning the reserved physical interval.
   * @throws Error for a foreign or stale identity.
   */
  free(handle: GpuBufferAllocation): boolean {
    const slot = this._resolve(handle);
    if (this._pins[slot] !== 0) {
      return false;
    }
    this._dropAllocation(slot);
    return true;
  }

  /**
   * Prepare a native storage window at a layout/resource preparation boundary.
   * @param handle Exact live allocation of this active Pool.
   * @param window Range-relative static/dynamic byte offsets and size; whole-bank requires omission.
   * @returns Stable native resource, BANK identity, native window and logical-data location/length.
   * @throws Error for inactive/stale/foreign identity; TypeError/RangeError for illegal window.
   */
  prepareBinding(handle: GpuBufferAllocation, window?: BufferBindingWindow): PreparedPoolBufferBinding {
    this._requireActive();
    const slot = this._resolve(handle);
    const bank = this._slotBanks[slot]!;
    bank.ranges.getRange(this._localSlots[slot]!, this._range);
    if (this._bindingMode === 'whole-bank') {
      if (window !== undefined) {
        throw new TypeError('Whole-bank binding does not accept an allocation window.');
      }
      return Object.freeze({
        resource: bank.backing.resource,
        bankId: bank.id,
        offset: 0,
        byteLength: this.effectiveBankBytes,
        dynamicOffset: 0,
        dataOffset: this._range.offset,
        dataByteLength: handle.byteLength,
      });
    }
    const { offset = 0, dynamicOffset = 0, byteLength } = window ?? {};
    if (
      typeof offset !== 'number' ||
      typeof dynamicOffset !== 'number' ||
      (byteLength !== undefined && typeof byteLength !== 'number')
    ) {
      throw new TypeError('Storage binding window fields must be numbers.');
    }
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % this._storageOffsetAlignment !== 0 ||
      !Number.isInteger(dynamicOffset) ||
      dynamicOffset < 0 ||
      dynamicOffset > 0xffffffff ||
      dynamicOffset % this._storageOffsetAlignment !== 0
    ) {
      throw new RangeError('Invalid static or dynamic storage offset.');
    }
    const physicalBytes = this._range.byteLength;
    if (offset > physicalBytes || dynamicOffset > physicalBytes - offset) {
      throw new RangeError('Storage binding offsets exceed the allocation.');
    }
    const availableBytes = physicalBytes - offset - dynamicOffset;
    const size = byteLength ?? availableBytes;
    if (
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size % 4 !== 0 ||
      size < this._minimumBindingSize ||
      size > this._maximumBindingBytes ||
      size > availableBytes
    ) {
      throw new RangeError('Invalid storage binding window length.');
    }
    return Object.freeze({
      resource: bank.backing.resource,
      bankId: bank.id,
      offset: this._range.offset + offset,
      byteLength: size,
      dynamicOffset,
      dataOffset: 0,
      dataByteLength: Math.min(size, Math.max(0, handle.byteLength - offset - dynamicOffset)),
    });
  }

  /** Retire empty BANKs explicitly through the existing Backend lifecycle.
   * @returns No value; active encoders keep backing charged until actual destruction.
   */
  trimEmptyBanks(): void {
    for (const bank of this._banks.values()) {
      if (!bank.retiring && bank.ranges.allocationCount === 0) {
        this._retireBank(bank);
      }
    }
  }

  /**
   * Close the Pool and retire its own remaining BANKs, without waiting for GPU completion.
   * @returns No value; repeated close is harmless, and pending native destruction still settles later.
   * @throws Error if an active Pool still has live allocations; invalidated Pools may revoke stale records.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    if (this._active && this._allocationCount !== 0) {
      throw new Error('Cannot destroy an active Pool with live allocations.');
    }
    this._destroyed = true;
    this.invalidateDevice();
    for (let slot = 0; slot < this._maximumAllocations; slot++) {
      if (this._handles[slot] !== undefined) {
        this._dropAllocation(slot);
      }
    }
    for (const bank of this._banks.values()) {
      if (!bank.retiring) {
        this._retireBank(bank);
      }
    }
  }

  /**
   * Fill explicit diagnostics; gap scans occur only when requested by the caller.
   * @param target Reusable caller-owned Pool byte/count statistics, including active and retiring BANK totals.
   * @returns No value; never called implicitly by a stable frame.
   */
  readStatsInto(target: GpuBufferPoolStatistics): void {
    let totalFreeBytes = 0;
    let largestFreeRangeBytes = 0;
    let largestAllocatableBytes = 0;
    for (const bank of this._banks.values()) {
      if (bank.retiring) {
        continue;
      }
      bank.ranges.readStatsInto(this._rangeStats);
      totalFreeBytes += this._rangeStats.freeBytes;
      largestFreeRangeBytes = Math.max(largestFreeRangeBytes, this._rangeStats.largestFreeRangeBytes);
      largestAllocatableBytes = Math.max(largestAllocatableBytes, this._rangeStats.largestAllocatableBytes);
    }
    target.poolId = this.poolId;
    target.active = this._active;
    target.effectiveBankBytes = this.effectiveBankBytes;
    target.bankCount = this._banks.size;
    target.retiringBankCount = this._retiringBankCount;
    target.backingBytes = this._backingBytes;
    target.pendingCreateReservedBytes = this._pendingCreateReservedBytes;
    target.budgetChargedBytes = this._backingBytes + this._pendingCreateReservedBytes;
    target.retiringBackingBytes = this._retiringBackingBytes;
    target.allocationCount = this._allocationCount;
    target.requestedBytes = this._requestedBytes;
    target.reservedBytes = this._reservedBytes;
    target.pinnedAllocationCount = this._pinnedAllocationCount;
    target.totalFreeBytes = totalFreeBytes;
    target.largestFreeRangeBytes = largestFreeRangeBytes;
    target.largestAllocatableBytes = largestAllocatableBytes;
  }

  /**
   * @internal
   * @param backing Parent logically retired by the actual Backend.
   * @returns No value; unexpected retirement of live data invalidates this Pool once.
   */
  notifyBackingRetired(backing: ManagedBufferBacking): void {
    const bank = this._banks.get(backing)!;
    bank.retiring = true;
    this._retiringBankCount++;
    this._retiringBackingBytes += this.effectiveBankBytes;
    if (!bank.retirementRequested && bank.ranges.allocationCount !== 0) {
      this.invalidateDevice();
    }
  }

  /**
   * @internal
   * @param backing Parent actually destroyed by Backend.
   * @returns No value; revoke residual handles and settle this BANK's counters.
   */
  notifyBackingDestroyed(backing: ManagedBufferBacking): void {
    const bank = this._banks.get(backing)!;
    if (bank.ranges.allocationCount !== 0) {
      this.invalidateDevice();
    }
    for (let slot = 0; slot < this._maximumAllocations; slot++) {
      if (this._slotBanks[slot] === bank) {
        this._dropAllocation(slot);
      }
    }
    if (bank.retiring) {
      this._retiringBankCount--;
      this._retiringBackingBytes -= this.effectiveBankBytes;
    }
    this._backingBytes -= this.effectiveBankBytes;
    this._banks.delete(backing);
  }

  /**
   * @internal Stop new publication and detach the active registration.
   * @returns No value; existing handles may still unpin/free before native destruction.
   */
  invalidateDevice(): void {
    this._active = false;
    this._manager.unregisterPool(this);
  }

  /**
   * @private Enforce the actual device/Pool publication lifetime.
   * @returns No value.
   * @throws Error after close or invalidation.
   */
  private _requireActive(): void {
    if (!this._active) {
      throw new Error('GPU buffer Pool is inactive.');
    }
  }

  /**
   * @private
   * @param handle Exact immutable owner handle.
   * @returns Its proven live global slot.
   * @throws Error for foreign, forged or stale identity.
   */
  private _resolve(handle: GpuBufferAllocation): number {
    if (
      handle.poolId !== this.poolId ||
      this._handles[handle.slot] !== handle ||
      this._generations[handle.slot] !== handle.generation
    ) {
      throw new Error('GPU buffer allocation is stale or belongs to another Pool.');
    }
    return handle.slot;
  }

  /**
   * @private
   * @param slot Free global slot.
   * @param bank Reserved parent.
   * @param localSlot Its successful range slot.
   * @param byteLength Logical bytes.
   * @param reservedBytes Physical bytes.
   * @returns One newly published frozen handle.
   */
  private _publish(
    slot: number,
    bank: Bank,
    localSlot: number,
    byteLength: number,
    reservedBytes: number
  ): GpuBufferAllocation {
    const generation = this._generations[slot]! + 1;
    const handle = Object.freeze({ poolId: this.poolId, slot, generation, byteLength });
    this._generations[slot] = generation;
    this._handles[slot] = handle;
    this._slotBanks[slot] = bank;
    this._localSlots[slot] = localSlot;
    this._allocationCount++;
    this._requestedBytes += byteLength;
    this._reservedBytes += reservedBytes;
    return handle;
  }

  /**
   * @private
   * @param slot Proven live allocation being freed or revoked at actual destruction.
   * @returns No value; release its reserved range and all slot counters.
   */
  private _dropAllocation(slot: number): void {
    const bank = this._slotBanks[slot]!;
    const handle = this._handles[slot]!;
    bank.ranges.getRange(this._localSlots[slot]!, this._range);
    this._reservedBytes -= this._range.byteLength;
    bank.ranges.release(this._localSlots[slot]!);
    this._allocationCount--;
    this._requestedBytes -= handle.byteLength;
    if (this._pins[slot] !== 0) {
      this._pinnedAllocationCount--;
    }
    this._pins[slot] = 0;
    this._handles[slot] = undefined;
    this._slotBanks[slot] = undefined;
  }

  /**
   * @private
   * @param bank Proven empty or invalidated parent.
   * @returns No value; distinguish this intentional retirement from an external owner revocation.
   */
  private _retireBank(bank: Bank): void {
    bank.retirementRequested = true;
    this._manager.releaseBacking(bank.backing);
  }

  /**
   * @private
   * @param scope Budget authority preventing a fixed BANK.
   * @param requestedBytes Logical request.
   * @param reservedBytes Rounded physical request.
   * @param remainingBytes That authority's actual remaining bytes.
   * @returns Fragmentation only when real existing usable space could satisfy the total request.
   */
  private _budgetFailure(
    scope: 'pool' | 'manager',
    requestedBytes: number,
    reservedBytes: number,
    remainingBytes: number
  ): BufferPoolFailure {
    let totalFreeBytes = 0;
    let largestAllocatableBytes = 0;
    for (const bank of this._banks.values()) {
      if (bank.retiring) {
        continue;
      }
      bank.ranges.readStatsInto(this._rangeStats);
      totalFreeBytes += this._rangeStats.freeBytes;
      largestAllocatableBytes = Math.max(largestAllocatableBytes, this._rangeStats.largestAllocatableBytes);
    }
    if (totalFreeBytes >= reservedBytes && largestAllocatableBytes < reservedBytes) {
      return {
        reason: 'fragmented',
        scope,
        requestedBytes,
        reservedBytes,
        requiredBackingBytes: this.effectiveBankBytes,
        remainingBytes,
        totalFreeBytes,
        largestAllocatableBytes,
      };
    }
    return {
      reason: 'budget-exhausted',
      scope,
      requestedBytes,
      requiredBackingBytes: this.effectiveBankBytes,
      remainingBytes,
    };
  }
}

/**
 * @private
 * @param first Positive safe alignment.
 * @param second Positive safe alignment.
 * @returns Their safe integer least common multiple.
 * @throws RangeError if no safe numeric alignment exists.
 */
function _lcm(first: number, second: number): number {
  let a = first;
  let b = second;
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  const result = (first / a) * second;
  if (!Number.isSafeInteger(result)) {
    throw new RangeError('Storage Pool alignment LCM exceeds safe integers.');
  }
  return result;
}
