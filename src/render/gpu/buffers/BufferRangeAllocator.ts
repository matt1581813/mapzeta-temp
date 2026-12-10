/** A caller-owned byte range written by BufferRangeAllocator.getRange. */
export interface BufferRange {
  /** Start in bytes, aligned to the allocator's alignmentBytes. */
  offset: number;
  /** Requested byte length, without padding. */
  byteLength: number;
}

/** Caller-owned, on-demand statistics for one logical byte capacity. */
export interface BufferRangeStatistics {
  /** Total logical capacity in bytes. */
  capacityBytes: number;
  /** Sum of live requested byte lengths, excluding alignment padding. */
  allocatedBytes: number;
  /** Capacity minus live requested bytes, including alignment gaps. */
  freeBytes: number;
  /** Number of occupied allocation slots. */
  allocationCount: number;
  /** Largest continuous free gap before considering alignment. */
  largestFreeRangeBytes: number;
  /** Largest request that fits after aligning its starting offset. */
  largestAllocatableBytes: number;
}

/**
 * Allocate aligned byte ranges by scanning at most 64 occupied extents.
 * Slots are reusable internal indices, without generation or owner identity.
 * The allocator owns only fixed-size metadata, never backing bytes or GPU resources.
 */
export class BufferRangeAllocator {
  /** A valid request has no sufficiently large aligned continuous gap. */
  static readonly NO_SPACE = -1;
  /** A valid request within capacity has no free allocation slot. */
  static readonly NO_SLOT = -2;

  /** Logical byte capacity; no byte array of this size is created. */
  readonly capacityBytes: number;
  /** Maximum live allocations, restricted to 1..64 for this CPU algorithm. */
  readonly maximumAllocations: number;
  /** Positive byte alignment of starting offsets; need not be a power of two. */
  readonly alignmentBytes: number;

  private readonly _offsets: Float64Array;
  private readonly _byteLengths: Float64Array;
  private readonly _orderedSlots: Uint8Array;
  private _allocatedBytes = 0;
  private _allocationCount = 0;

  /**
   * Admit immutable limits and allocate bounded slot metadata once.
   * @param capacityBytes Positive safe integer capacity in bytes, including values above 2^32.
   * @param maximumAllocations Maximum simultaneous allocations, an integer in 1..64.
   * @param alignmentBytes Positive safe integer start alignment in bytes; defaults to 1.
   * @throws {RangeError} A capacity, slot limit or alignment is invalid.
   */
  constructor(capacityBytes: number, maximumAllocations: number, alignmentBytes = 1) {
    if (
      !Number.isSafeInteger(capacityBytes) ||
      capacityBytes < 1 ||
      !Number.isInteger(maximumAllocations) ||
      maximumAllocations < 1 ||
      maximumAllocations > 64 ||
      !Number.isSafeInteger(alignmentBytes) ||
      alignmentBytes < 1
    ) {
      throw new RangeError('Invalid buffer range allocator limits.');
    }
    this.capacityBytes = capacityBytes;
    this.maximumAllocations = maximumAllocations;
    this.alignmentBytes = alignmentBytes;
    this._offsets = new Float64Array(maximumAllocations);
    // Positive request lengths let zero identify a free slot without a second occupancy table.
    this._byteLengths = new Float64Array(maximumAllocations);
    this._orderedSlots = new Uint8Array(maximumAllocations);
  }

  /**
   * @returns Sum of live requested bytes, excluding alignment padding.
   */
  get allocatedBytes(): number {
    return this._allocatedBytes;
  }

  /**
   * @returns Number of occupied allocation slots.
   */
  get allocationCount(): number {
    return this._allocationCount;
  }

  /**
   * Reserve the lowest aligned fitting address and the smallest free slot.
   * @param byteLength Positive safe integer request length in bytes; it is not rounded up.
   * @returns A slot, NO_SPACE if the request exceeds capacity, otherwise NO_SLOT when full,
   * or NO_SPACE when no aligned continuous gap fits. Failure leaves all state unchanged.
   * @throws {RangeError} byteLength is not a positive safe integer.
   */
  tryAllocate(byteLength: number): number {
    if (!Number.isSafeInteger(byteLength) || byteLength < 1) {
      throw new RangeError('Buffer range byteLength must be a positive safe integer.');
    }
    if (byteLength > this.capacityBytes) {
      return BufferRangeAllocator.NO_SPACE;
    }
    if (this._allocationCount === this.maximumAllocations) {
      return BufferRangeAllocator.NO_SLOT;
    }

    let slot = 0;
    while (this._byteLengths[slot] !== 0) {
      slot++;
    }

    let cursor = 0;
    for (let position = 0; position <= this._allocationCount; position++) {
      const occupiedSlot = this._orderedSlots[position]!;
      const gapEnd = position < this._allocationCount ? this._offsets[occupiedSlot]! : this.capacityBytes;
      const gapBytes = gapEnd - cursor;
      const remainder = cursor % this.alignmentBytes;
      const paddingBytes = remainder === 0 ? 0 : this.alignmentBytes - remainder;

      // Compare within the known safe gap before adding padding, so alignment cannot overflow.
      if (byteLength <= gapBytes && paddingBytes <= gapBytes - byteLength) {
        const offset = cursor + paddingBytes;
        for (let index = this._allocationCount; index > position; index--) {
          this._orderedSlots[index] = this._orderedSlots[index - 1]!;
        }
        this._orderedSlots[position] = slot;
        this._offsets[slot] = offset;
        this._byteLengths[slot] = byteLength;
        this._allocatedBytes += byteLength;
        this._allocationCount++;
        return slot;
      }
      if (position < this._allocationCount) {
        cursor = gapEnd + this._byteLengths[occupiedSlot]!;
      }
    }
    return BufferRangeAllocator.NO_SPACE;
  }

  /**
   * Return an occupied slot's extent to subsequent first-fit scans.
   * @param slot Integer internal slot in [0, maximumAllocations).
   * @returns True when released, or false when the valid slot was already free.
   * @throws {RangeError} slot is outside the integer slot range.
   */
  release(slot: number): boolean {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.maximumAllocations) {
      throw new RangeError('Invalid buffer range slot.');
    }
    const byteLength = this._byteLengths[slot]!;
    if (byteLength === 0) {
      return false;
    }

    let position = 0;
    while (this._orderedSlots[position] !== slot) {
      position++;
    }
    for (let index = position + 1; index < this._allocationCount; index++) {
      this._orderedSlots[index - 1] = this._orderedSlots[index]!;
    }
    this._byteLengths[slot] = 0;
    this._allocatedBytes -= byteLength;
    this._allocationCount--;
    return true;
  }

  /**
   * Read an occupied extent at a preparation or low-frequency access boundary.
   * @param slot Integer occupied internal slot in [0, maximumAllocations).
   * @param target Caller-owned range; offset and byteLength are overwritten in bytes.
   * @returns No value; fills target without creating a snapshot.
   * @throws {RangeError} slot is invalid or currently free.
   */
  getRange(slot: number, target: BufferRange): void {
    if (
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot >= this.maximumAllocations ||
      this._byteLengths[slot] === 0
    ) {
      throw new RangeError('Buffer range slot is invalid or free.');
    }
    target.offset = this._offsets[slot]!;
    target.byteLength = this._byteLengths[slot]!;
  }

  /**
   * Scan actual gaps for diagnostics, including alignment padding as free bytes.
   * @param target Caller-owned statistics; all byte totals, gap lengths and allocationCount are overwritten.
   * @returns No value; fills target without allocating containers or snapshots.
   */
  readStatsInto(target: BufferRangeStatistics): void {
    let cursor = 0;
    let largestFreeRangeBytes = 0;
    let largestAllocatableBytes = 0;
    for (let position = 0; position <= this._allocationCount; position++) {
      const occupiedSlot = this._orderedSlots[position]!;
      const gapEnd = position < this._allocationCount ? this._offsets[occupiedSlot]! : this.capacityBytes;
      const gapBytes = gapEnd - cursor;
      const remainder = cursor % this.alignmentBytes;
      const paddingBytes = remainder === 0 ? 0 : this.alignmentBytes - remainder;
      largestFreeRangeBytes = Math.max(largestFreeRangeBytes, gapBytes);
      // A raw gap can contain no legal aligned start, even while its bytes remain free.
      if (paddingBytes <= gapBytes) {
        largestAllocatableBytes = Math.max(largestAllocatableBytes, gapBytes - paddingBytes);
      }
      if (position < this._allocationCount) {
        cursor = gapEnd + this._byteLengths[occupiedSlot]!;
      }
    }
    target.capacityBytes = this.capacityBytes;
    target.allocatedBytes = this._allocatedBytes;
    target.freeBytes = this.capacityBytes - this._allocatedBytes;
    target.allocationCount = this._allocationCount;
    target.largestFreeRangeBytes = largestFreeRangeBytes;
    target.largestAllocatableBytes = largestAllocatableBytes;
  }
}
