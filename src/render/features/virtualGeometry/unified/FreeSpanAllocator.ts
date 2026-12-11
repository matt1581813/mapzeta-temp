/**
 * Lowest-index-first integer slot allocator backed by a two-level u32 bitmap.
 * Supports O(1) lowest-free-slot lookup so long-lived allocations pack into lower banks.
 */
export class SlotFreelist {
  private _capacity: number;
  private _usedCount = 0;
  private _words: Uint32Array;
  private _summary: Uint32Array;

  constructor(initialCapacity: number) {
    if (!Number.isInteger(initialCapacity) || initialCapacity < 0) {
      throw new RangeError('SlotFreelist capacity must be a non-negative integer.');
    }
    this._capacity = initialCapacity;
    const wordCount = Math.ceil(initialCapacity / 32);
    this._words = new Uint32Array(wordCount);
    this._summary = new Uint32Array(Math.ceil(wordCount / 32));
    this._markFreeRange(0, initialCapacity);
  }

  get capacity(): number {
    return this._capacity;
  }

  get usedCount(): number {
    return this._usedCount;
  }

  get freeCount(): number {
    return this._capacity - this._usedCount;
  }

  isAllocated(slot: number): boolean {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this._capacity) {
      return false;
    }
    const wordIndex = slot >>> 5;
    return (this._words[wordIndex]! & (1 << (slot & 31))) === 0;
  }

  allocate(): number {
    return this.allocateLowest();
  }

  allocateLowest(): number {
    if (this._usedCount === this._capacity) {
      return -1;
    }
    for (let s = 0; s < this._summary.length; s++) {
      const summaryWord = this._summary[s]!;
      if (summaryWord === 0) {
        continue;
      }
      // Isolate lowest set bit: lsb = x & -x, bitIndex = 31 - clz32(lsb).
      const summaryBit = 31 - Math.clz32(summaryWord & -summaryWord);
      const wordIndex = (s << 5) + summaryBit;
      const freeMask = this._words[wordIndex]!;
      const bitIndex = 31 - Math.clz32(freeMask & -freeMask);
      const slot = (wordIndex << 5) + bitIndex;
      const nextMask = (freeMask & ~(1 << bitIndex)) >>> 0;
      this._words[wordIndex] = nextMask;
      if (nextMask === 0) {
        this._summary[s] = (summaryWord & ~(1 << summaryBit)) >>> 0;
      }
      this._usedCount++;
      return slot;
    }
    return -1;
  }

  free(slot: number): void {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this._capacity) {
      throw new RangeError('Slot index out of range: ' + slot);
    }
    const wordIndex = slot >>> 5;
    const bitMask = (1 << (slot & 31)) >>> 0;
    const current = this._words[wordIndex]!;
    if ((current & bitMask) !== 0) {
      throw new Error('Slot double-free detected: ' + slot);
    }
    this._words[wordIndex] = (current | bitMask) >>> 0;
    const summaryIndex = wordIndex >>> 5;
    this._summary[summaryIndex] = (this._summary[summaryIndex]! | (1 << (wordIndex & 31))) >>> 0;
    this._usedCount--;
  }

  grow(newCapacity: number): void {
    if (!Number.isInteger(newCapacity) || newCapacity < this._capacity) {
      throw new RangeError('SlotFreelist cannot shrink or accept invalid capacity.');
    }
    if (newCapacity === this._capacity) {
      return;
    }
    const oldCapacity = this._capacity;
    const newWordCount = Math.ceil(newCapacity / 32);
    if (newWordCount > this._words.length) {
      const nextWords = new Uint32Array(newWordCount);
      nextWords.set(this._words);
      this._words = nextWords;
      const newSummaryCount = Math.ceil(newWordCount / 32);
      if (newSummaryCount > this._summary.length) {
        const nextSummary = new Uint32Array(newSummaryCount);
        nextSummary.set(this._summary);
        this._summary = nextSummary;
      }
    }
    this._capacity = newCapacity;
    this._markFreeRange(oldCapacity, newCapacity);
  }

  private _markFreeRange(start: number, end: number): void {
    for (let slot = start; slot < end; slot++) {
      const wordIndex = slot >>> 5;
      this._words[wordIndex] = (this._words[wordIndex]! | (1 << (slot & 31))) >>> 0;
      const summaryIndex = wordIndex >>> 5;
      this._summary[summaryIndex] = (this._summary[summaryIndex]! | (1 << (wordIndex & 31))) >>> 0;
    }
  }
}

interface FreeSpan {
  offset: number;
  length: number;
}

/**
 * Coalescing first-fit span allocator over a contiguous integer word range.
 * Intended for cold hierarchy/page-state slab management rather than per-frame allocation.
 */
export class FreeSpanAllocator {
  private _capacity: number;
  private _usedWords = 0;
  private readonly _free: FreeSpan[] = [];

  constructor(initialCapacity: number) {
    if (!Number.isInteger(initialCapacity) || initialCapacity < 0) {
      throw new RangeError('FreeSpanAllocator capacity must be a non-negative integer.');
    }
    this._capacity = initialCapacity;
    if (initialCapacity > 0) {
      this._free.push({ offset: 0, length: initialCapacity });
    }
  }

  get capacity(): number {
    return this._capacity;
  }

  get usedWords(): number {
    return this._usedWords;
  }

  get freeWords(): number {
    return this._capacity - this._usedWords;
  }

  get largestFreeSpan(): number {
    let max = 0;
    for (const span of this._free) {
      if (span.length > max) {
        max = span.length;
      }
    }
    return max;
  }

  get highWater(): number {
    const last = this._free[this._free.length - 1];
    if (last !== undefined && last.offset + last.length === this._capacity) {
      return last.offset;
    }
    return this._capacity;
  }

  allocate(length: number, alignment = 1): number {
    if (!Number.isInteger(length) || length < 1) {
      throw new RangeError('Allocation length must be a positive integer.');
    }
    if (!Number.isInteger(alignment) || alignment < 1) {
      throw new RangeError('Allocation alignment must be a positive integer.');
    }
    for (let i = 0; i < this._free.length; i++) {
      const span = this._free[i]!;
      const aligned = Math.ceil(span.offset / alignment) * alignment;
      const pad = aligned - span.offset;
      if (pad + length > span.length) {
        continue;
      }
      const tailOffset = aligned + length;
      const tailLength = span.offset + span.length - tailOffset;
      if (pad > 0 && tailLength > 0) {
        span.length = pad;
        this._free.splice(i + 1, 0, { offset: tailOffset, length: tailLength });
      } else if (pad > 0) {
        span.length = pad;
      } else if (tailLength > 0) {
        span.offset = tailOffset;
        span.length = tailLength;
      } else {
        this._free.splice(i, 1);
      }
      this._usedWords += length;
      return aligned;
    }
    return -1;
  }

  free(offset: number, length: number): void {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1) {
      throw new RangeError('Invalid span range to free.');
    }
    const end = offset + length;
    if (end > this._capacity) {
      throw new RangeError('Freed span exceeds allocator capacity.');
    }
    let insertAt = 0;
    while (insertAt < this._free.length && this._free[insertAt]!.offset < offset) {
      insertAt++;
    }
    const prev = insertAt > 0 ? this._free[insertAt - 1] : undefined;
    const next = insertAt < this._free.length ? this._free[insertAt] : undefined;
    if (
      (prev !== undefined && prev.offset + prev.length > offset) ||
      (next !== undefined && end > next.offset)
    ) {
      throw new Error(`Double-free or overlapping span [${offset}, ${end}).`);
    }
    const mergePrev = prev !== undefined && prev.offset + prev.length === offset;
    const mergeNext = next !== undefined && end === next.offset;
    if (mergePrev && mergeNext) {
      prev!.length += length + next!.length;
      this._free.splice(insertAt, 1);
    } else if (mergePrev) {
      prev!.length += length;
    } else if (mergeNext) {
      next!.offset = offset;
      next!.length += length;
    } else {
      this._free.splice(insertAt, 0, { offset, length });
    }
    this._usedWords -= length;
  }

  grow(newCapacity: number): void {
    if (!Number.isInteger(newCapacity) || newCapacity < this._capacity) {
      throw new RangeError('FreeSpanAllocator cannot shrink or accept invalid capacity.');
    }
    if (newCapacity === this._capacity) {
      return;
    }
    const added = newCapacity - this._capacity;
    const last = this._free[this._free.length - 1];
    if (last !== undefined && last.offset + last.length === this._capacity) {
      last.length += added;
    } else {
      this._free.push({ offset: this._capacity, length: added });
    }
    this._capacity = newCapacity;
  }
}
