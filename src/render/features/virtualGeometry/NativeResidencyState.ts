import { NATIVE_RESIDENCY_MAXIMUM_SLOTS } from '../../../shared/nanite/NativeProfileLimits.js';

interface PageExtent {
  readonly vertices: number;
  readonly indices: number;
  readonly compactIndices: number;
}

interface BankAddressOrder {
  readonly heads: Int16Array;
  readonly next: Int16Array;
  readonly previous: Int16Array;
  /** Predecessor of the most recently probed gap, committed only when both streams fit. */
  precedingGap: number;
}

function createAddressOrder(banks: number, slots: number): BankAddressOrder {
  return {
    heads: new Int16Array(banks).fill(-1),
    next: new Int16Array(slots),
    previous: new Int16Array(slots),
    precedingGap: -1,
  };
}

function copyAddressOrder(target: BankAddressOrder, source: BankAddressOrder): void {
  target.heads.set(source.heads);
  target.next.set(source.next);
  target.previous.set(source.previous);
}

/** Bounded paired GPU-address ledger. It owns no device, timers, frame driver or geometry bytes. */
export class NativeResidencyState {
  /** Physical BANK identity; vertex/index offsets below are local to that same BANK. */
  readonly bank: Uint8Array;
  readonly vertexBase: Uint32Array;
  readonly indexBase: Uint32Array;
  readonly vertices: Uint32Array;
  readonly indices: Uint32Array;
  readonly pins: Uint16Array;
  readonly generation: Uint32Array;
  private readonly _used: Uint8Array;
  private readonly _recent: Float64Array;
  private readonly _vertexOrder: BankAddressOrder;
  private readonly _indexOrder: BankAddressOrder;
  private readonly _compactIndicesByBank: Uint32Array;
  private readonly _compactIndicesBySlot: Uint32Array;
  private _clock = 0;
  private _firstFree = 0;
  // Upper bounds for any eviction plan. Only pinned spans survive every legal LRU prefix.
  private readonly _reclaimableVertexGap: Float64Array;
  private readonly _reclaimableIndexGap: Float64Array;
  private readonly _pinnedCompact: Float64Array;
  private _reclaimProbe: NativeResidencyState | undefined;
  availableBanks: number;
  usedVertices = 0;
  usedIndices = 0;
  /** Admit immutable pool capacities at creation, outside rendering.
   * @param vertexCapacity Vertex count per physical BANK.
   * @param indexCapacity Uint32 index count per physical BANK.
   * @param maximumPages Maximum simultaneous allocations,1..4096;admitted once at creation.
   * @param bankCount Fixed physical BANK count,1..64;defaults to the original single BANK.
   * @throws RangeError for unsupported sizes.
   */
  constructor(
    readonly vertexCapacity: number,
    readonly indexCapacity: number,
    readonly maximumPages: number,
    readonly bankCount = 1
  ) {
    if (
      !Number.isSafeInteger(vertexCapacity) ||
      vertexCapacity < 1 ||
      !Number.isSafeInteger(indexCapacity) ||
      indexCapacity < 1 ||
      !Number.isInteger(maximumPages) ||
      maximumPages < 1 ||
      maximumPages > NATIVE_RESIDENCY_MAXIMUM_SLOTS ||
      !Number.isInteger(bankCount) ||
      bankCount < 1 ||
      bankCount > 64
    ) {
      throw new RangeError('Invalid native residency capacity.');
    }
    this.availableBanks = bankCount;
    this._reclaimableVertexGap = new Float64Array(bankCount).fill(-1);
    this._reclaimableIndexGap = new Float64Array(bankCount);
    this._pinnedCompact = new Float64Array(bankCount);
    this.bank = new Uint8Array(maximumPages);
    this.vertexBase = new Uint32Array(maximumPages);
    this.indexBase = new Uint32Array(maximumPages);
    this.vertices = new Uint32Array(maximumPages);
    this.indices = new Uint32Array(maximumPages);
    this.pins = new Uint16Array(maximumPages);
    this.generation = new Uint32Array(maximumPages);
    this._used = new Uint8Array(maximumPages);
    this._recent = new Float64Array(maximumPages);
    this._vertexOrder = createAddressOrder(bankCount, maximumPages);
    this._indexOrder = createAddressOrder(bankCount, maximumPages);
    this._compactIndicesByBank = new Uint32Array(bankCount);
    this._compactIndicesBySlot = new Uint32Array(maximumPages);
  }
  /**
   * @internal Reserve admitted page extents atomically in both address spaces.
   * @param vertices Actual page vertices.
   * @param indices Actual page indices.
   * @param compactIndices Maximum output indices for all placements of this page.
   * @returns Slot identity,or -1 without changing either ledger if no complete pair fits.
   */
  reserve(vertices: number, indices: number, compactIndices = indices): number {
    const slot = this._firstFree;
    if (slot === this.maximumPages) {
      return -1;
    }
    let bank = 0;
    let vertexBase = -1;
    let indexBase = -1;
    for (; bank < this.availableBanks; bank++) {
      // Compaction can copy one resident span for multiple placements. Its output has the same
      // capacity as the input bank, so admit the copies without allocating extra source ranges.
      if (this._compactIndicesByBank[bank]! + compactIndices > this.indexCapacity) {
        continue;
      }
      vertexBase = this._find(
        this._vertexOrder,
        this.vertexBase,
        this.vertices,
        this.vertexCapacity,
        vertices,
        bank
      );
      if (vertexBase === -1) {
        continue;
      }
      indexBase = this._find(
        this._indexOrder,
        this.indexBase,
        this.indices,
        this.indexCapacity,
        indices,
        bank
      );
      if (indexBase !== -1) {
        break;
      }
    }
    if (bank === this.availableBanks) {
      return -1;
    }
    this._used[slot] = 1;
    let free = slot + 1;
    while (free < this.maximumPages && this._used[free] !== 0) {
      free++;
    }
    this._firstFree = free;
    this.bank[slot] = bank;
    this.vertexBase[slot] = vertexBase;
    this.indexBase[slot] = indexBase;
    this.vertices[slot] = vertices;
    this.indices[slot] = indices;
    this._compactIndicesBySlot[slot] = compactIndices;
    this._compactIndicesByBank[bank] = this._compactIndicesByBank[bank]! + compactIndices;
    this.generation[slot] = this.generation[slot]! + 1;
    this.usedVertices += vertices;
    this.usedIndices += indices;
    this._insert(this._vertexOrder, slot, bank);
    this._insert(this._indexOrder, slot, bank);
    this.touch(slot);
    return slot;
  }
  /** Reserve the whole group in the same order used by the pressure probe. */
  reserveGroup(extents: readonly PageExtent[]): number[] | undefined {
    const slots: number[] = [];
    for (const { vertices, indices, compactIndices } of extents) {
      const slot = this.reserve(vertices, indices, compactIndices);
      if (slot === -1) {
        for (const reserved of slots) {
          this.release(reserved);
        }
        return undefined;
      }
      slots.push(slot);
    }
    return slots;
  }

  /** Probe the paired extents before committing any LRU revocation in the real pool. */
  planGroupEvictions(extents: readonly PageExtent[], retainedSlots: readonly number[]): number[] | undefined {
    for (const extent of extents) {
      let fits = false;
      for (let bank = 0; bank < this.availableBanks; bank++) {
        if (this._reclaimableVertexGap[bank] === -1) {
          this._reclaimableVertexGap[bank] = this._largestUnpinnedGap(
            this._vertexOrder,
            this.vertexBase,
            this.vertices,
            this.vertexCapacity,
            bank
          );
          this._reclaimableIndexGap[bank] = this._largestUnpinnedGap(
            this._indexOrder,
            this.indexBase,
            this.indices,
            this.indexCapacity,
            bank
          );
        }
        if (
          extent.vertices <= this._reclaimableVertexGap[bank]! &&
          extent.indices <= this._reclaimableIndexGap[bank]! &&
          extent.compactIndices <= this.indexCapacity - this._pinnedCompact[bank]!
        ) {
          fits = true;
          break;
        }
      }
      if (!fits) {
        return undefined;
      }
    }
    const probe = (this._reclaimProbe ??= new NativeResidencyState(
      this.vertexCapacity,
      this.indexCapacity,
      this.maximumPages,
      this.bankCount
    ));
    probe.availableBanks = this.availableBanks;
    probe._firstFree = this._firstFree;
    probe._pinnedCompact.set(this._pinnedCompact);
    probe.bank.set(this.bank);
    probe.vertexBase.set(this.vertexBase);
    probe.indexBase.set(this.indexBase);
    probe.vertices.set(this.vertices);
    probe.indices.set(this.indices);
    probe.pins.set(this.pins);
    probe._used.set(this._used);
    probe._recent.set(this._recent);
    probe._clock = this._clock;
    probe.usedVertices = this.usedVertices;
    probe.usedIndices = this.usedIndices;
    probe._compactIndicesByBank.set(this._compactIndicesByBank);
    probe._compactIndicesBySlot.set(this._compactIndicesBySlot);
    copyAddressOrder(probe._vertexOrder, this._vertexOrder);
    copyAddressOrder(probe._indexOrder, this._indexOrder);
    for (const slot of retainedSlots) {
      probe.pin(slot);
    }
    const evictions: number[] = [];
    for (;;) {
      const victim = probe.oldestUnpinned();
      if (victim === -1) {
        return undefined;
      }
      probe.release(victim);
      evictions.push(victim);
      if (probe.reserveGroup(extents) !== undefined) {
        return evictions;
      }
    }
  }

  /**
   * @internal
   * @param slot Live allocation.
   * @returns No value; one actual root/cut/installation owner retains it.
   */
  pin(slot: number): void {
    if (this.pins[slot] === 0) {
      const bank = this.bank[slot]!;
      this._pinnedCompact[bank] = this._pinnedCompact[bank]! + this._compactIndicesBySlot[slot]!;
      this._reclaimableVertexGap[bank] = -1;
    }
    this.pins[slot] = this.pins[slot]! + 1;
  }
  /**
   * @internal
   * @param slot Matching retained allocation.
   * @returns No value; removes precisely one lifetime owner.
   */
  unpin(slot: number): void {
    this.pins[slot] = this.pins[slot]! - 1;
    if (this.pins[slot] === 0) {
      const bank = this.bank[slot]!;
      this._pinnedCompact[bank] = this._pinnedCompact[bank]! - this._compactIndicesBySlot[slot]!;
      this._reclaimableVertexGap[bank] = -1;
    }
  }
  /**
   * @internal
   * @param slot Live allocation.
   * @returns No value; update only for real cut or installation use.
   */
  touch(slot: number): void {
    this._recent[slot] = ++this._clock;
  }
  /**
   * @internal
   * @param slot Known slot.
   * @returns False while borrowed or already free;true returns its two physical extents.
   */
  release(slot: number): boolean {
    if (this._used[slot] === 0 || this.pins[slot] !== 0) {
      return false;
    }
    this._used[slot] = 0;
    this._firstFree = Math.min(this._firstFree, slot);
    this.usedVertices -= this.vertices[slot]!;
    this.usedIndices -= this.indices[slot]!;
    const bank = this.bank[slot]!;
    this._compactIndicesByBank[bank] = this._compactIndicesByBank[bank]! - this._compactIndicesBySlot[slot]!;
    this._unlink(this._vertexOrder, slot);
    this._unlink(this._indexOrder, slot);
    return true;
  }
  /**
   * @internal
   * @param ownerSlots Optional resource-local slot list;limits eviction to that resource without allocating a filter.
   * @returns Oldest unlocked live slot,or -1 when every eligible allocation is protected.
   */
  oldestUnpinned(ownerSlots?: Int16Array): number {
    let slot = -1;
    let time = Infinity;
    const count = ownerSlots === undefined ? this.maximumPages : ownerSlots.length;
    for (let i = 0; i < count; i++) {
      const candidate = ownerSlots === undefined ? i : ownerSlots[i]!;
      if (
        candidate !== -1 &&
        this._used[candidate] !== 0 &&
        this.pins[candidate] === 0 &&
        this._recent[candidate]! < time
      ) {
        slot = candidate;
        time = this._recent[candidate]!;
      }
    }
    return slot;
  }
  /**
   * @private First-fit over one BANK's ascending extents. A probe changes no occupied links.
   */
  private _largestUnpinnedGap(
    order: BankAddressOrder,
    starts: Uint32Array,
    lengths: Uint32Array,
    capacity: number,
    bank: number
  ): number {
    let end = 0;
    let largest = 0;
    for (let slot = order.heads[bank]!; slot !== -1; slot = order.next[slot]!) {
      if (this.pins[slot] !== 0) {
        largest = Math.max(largest, starts[slot]! - end);
        end = starts[slot]! + lengths[slot]!;
      }
    }
    return Math.max(largest, capacity - end);
  }

  private _find(
    order: BankAddressOrder,
    starts: Uint32Array,
    lengths: Uint32Array,
    capacity: number,
    length: number,
    bank: number
  ): number {
    let start = 0;
    let previous = -1;
    for (let slot = order.heads[bank]!; slot !== -1; slot = order.next[slot]!) {
      if (start + length <= starts[slot]!) {
        break;
      }
      start = starts[slot]! + lengths[slot]!;
      previous = slot;
    }
    order.precedingGap = previous;
    return start + length <= capacity ? start : -1;
  }

  private _insert(order: BankAddressOrder, slot: number, bank: number): void {
    const previous = order.precedingGap;
    const next = previous === -1 ? order.heads[bank]! : order.next[previous]!;
    order.previous[slot] = previous;
    order.next[slot] = next;
    if (previous === -1) {
      order.heads[bank] = slot;
    } else {
      order.next[previous] = slot;
    }
    if (next !== -1) {
      order.previous[next] = slot;
    }
  }

  private _unlink(order: BankAddressOrder, slot: number): void {
    const previous = order.previous[slot]!;
    const next = order.next[slot]!;
    if (previous === -1) {
      order.heads[this.bank[slot]!] = next;
    } else {
      order.next[previous] = next;
    }
    if (next !== -1) {
      order.previous[next] = previous;
    }
  }
}
