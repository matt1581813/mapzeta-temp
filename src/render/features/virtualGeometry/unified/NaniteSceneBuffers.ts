import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import { NANITE_RESOURCE_RECORD_WORDS } from './NaniteLimits.js';

export interface StaticSection {
  words: Uint32Array<ArrayBuffer>;
  floats: Float32Array<ArrayBuffer>;
  dirtyMin: number;
  dirtyMax: number;
  writtenExtent: number;
}

function _markSectionDirty(sec: StaticSection, startWord: number, endWord: number): void {
  if (endWord <= startWord) {
    return;
  }
  if (startWord < sec.dirtyMin) {
    sec.dirtyMin = startWord;
  }
  if (endWord > sec.dirtyMax) {
    sec.dirtyMax = endWord;
  }
}

/**
 * Dual-section GPU storage buffer (ResourceRecords + flat Hierarchy/ClusterLod) with
 * power-of-2 growth clamped to device storage binding limits and deferred old-backing release.
 */
export class StaticSceneBuffer {
  backing: ManagedBufferBacking;
  buffer: GPUBuffer;
  readonly resources: StaticSection;
  readonly hierarchy: StaticSection;
  private _pendingRelease: ManagedBufferBacking | undefined;

  constructor(
    private readonly _manager: GpuBufferManager,
    initialResourceWords: number,
    initialHierarchyWords: number,
    private readonly _usage: GPUBufferUsageFlags,
    private readonly _maxBindingBytes: number,
    private readonly _onGrow: () => void
  ) {
    const resCap = Math.max(NANITE_RESOURCE_RECORD_WORDS, initialResourceWords);
    const hierCap = Math.max(64, initialHierarchyWords);
    const resAb = new ArrayBuffer(resCap * 4);
    const hierAb = new ArrayBuffer(hierCap * 4);
    this.resources = {
      words: new Uint32Array(resAb),
      floats: new Float32Array(resAb),
      dirtyMin: Infinity,
      dirtyMax: 0,
      writtenExtent: 0,
    };
    this.hierarchy = {
      words: new Uint32Array(hierAb),
      floats: new Float32Array(hierAb),
      dirtyMin: Infinity,
      dirtyMax: 0,
      writtenExtent: 0,
    };
    this.backing = this._createBacking((resCap + hierCap) * 4);
    this.buffer = this.backing.resource.resource!;
  }

  get hierarchyBaseWord(): number {
    return this.resources.words.length;
  }

  ensureCapacity(neededResWords: number, neededHierWords: number, liveHierExtent: number): void {
    const oldResCap = this.resources.words.length;
    const oldHierCap = this.hierarchy.words.length;
    if (neededResWords <= oldResCap && neededHierWords <= oldHierCap) {
      return;
    }

    let nextResCap = oldResCap;
    while (nextResCap < neededResWords) {
      nextResCap *= 2;
    }
    let nextHierCap = oldHierCap;
    while (nextHierCap < neededHierWords) {
      nextHierCap *= 2;
    }

    const maxTotalWords = Math.floor(this._maxBindingBytes / 4);
    if (neededResWords + neededHierWords > maxTotalWords) {
      throw new RangeError(
        `StaticSceneBuffer required ${(neededResWords + neededHierWords) * 4} bytes exceeding storage binding limit ${this._maxBindingBytes}.`
      );
    }
    if (nextResCap + nextHierCap > maxTotalWords) {
      // Clamp power-of-2 over-allocation so resources + hierarchy stays strictly within maxStorageBufferBindingSize.
      const maxRes = Math.max(neededResWords, Math.min(nextResCap, maxTotalWords - neededHierWords));
      nextResCap = Math.min(nextResCap, maxRes);
      nextHierCap = Math.max(neededHierWords, (maxTotalWords - nextResCap) & ~3);
    }

    const nextBacking = this._createBacking((nextResCap + nextHierCap) * 4);
    if (nextResCap > oldResCap) {
      const nextAb = new ArrayBuffer(nextResCap * 4);
      const nextWords = new Uint32Array(nextAb);
      nextWords.set(this.resources.words);
      this.resources.words = nextWords;
      this.resources.floats = new Float32Array(nextAb);
    }
    if (nextHierCap > oldHierCap) {
      const nextAb = new ArrayBuffer(nextHierCap * 4);
      const nextWords = new Uint32Array(nextAb);
      nextWords.set(this.hierarchy.words.subarray(0, Math.min(liveHierExtent, oldHierCap)));
      this.hierarchy.words = nextWords;
      this.hierarchy.floats = new Float32Array(nextAb);
    }

    if (this._pendingRelease !== undefined) {
      // Intermediate unsubmitted buffer has never been seen by GPU commands; safe to release immediately.
      this._manager.releaseBacking(this.backing);
    } else {
      this._pendingRelease = this.backing;
    }
    this.backing = nextBacking;
    this.buffer = nextBacking.resource.resource!;

    const resMark = Math.max(neededResWords, Math.min(this.resources.writtenExtent, nextResCap));
    if (resMark > 0) {
      this.resources.dirtyMin = 0;
      this.resources.dirtyMax = Math.max(this.resources.dirtyMax, resMark);
    }
    const hierMark = Math.max(liveHierExtent, Math.min(this.hierarchy.writtenExtent, nextHierCap));
    if (hierMark > 0) {
      this.hierarchy.dirtyMin = 0;
      this.hierarchy.dirtyMax = Math.max(this.hierarchy.dirtyMax, hierMark);
    }
    this._onGrow();
  }

  markResourceDirty(startWord: number, endWord: number): void {
    _markSectionDirty(this.resources, startWord, endWord);
  }

  markHierarchyDirty(startWord: number, endWord: number): void {
    _markSectionDirty(this.hierarchy, startWord, endWord);
  }

  flush(queue: GPUQueue): ManagedBufferBacking | undefined {
    const resBase = 0;
    if (this.resources.dirtyMin < this.resources.dirtyMax) {
      const start = Math.max(0, this.resources.dirtyMin);
      const end = Math.min(this.resources.words.length, this.resources.dirtyMax);
      if (end > start) {
        queue.writeBuffer(
          this.buffer,
          (resBase + start) * 4,
          this.resources.words.buffer,
          start * 4,
          (end - start) * 4
        );
        if (end > this.resources.writtenExtent) {
          this.resources.writtenExtent = end;
        }
      }
      this.resources.dirtyMin = Infinity;
      this.resources.dirtyMax = 0;
    }
    if (this.hierarchy.dirtyMin < this.hierarchy.dirtyMax) {
      const start = Math.max(0, this.hierarchy.dirtyMin);
      const end = Math.min(this.hierarchy.words.length, this.hierarchy.dirtyMax);
      if (end > start) {
        queue.writeBuffer(
          this.buffer,
          (this.hierarchyBaseWord + start) * 4,
          this.hierarchy.words.buffer,
          start * 4,
          (end - start) * 4
        );
        if (end > this.hierarchy.writtenExtent) {
          this.hierarchy.writtenExtent = end;
        }
      }
      this.hierarchy.dirtyMin = Infinity;
      this.hierarchy.dirtyMax = 0;
    }
    const releaseAfterSubmit = this._pendingRelease;
    this._pendingRelease = undefined;
    return releaseAfterSubmit;
  }

  restorePendingRelease(backing: ManagedBufferBacking): void {
    if (this._pendingRelease === undefined) {
      this._pendingRelease = backing;
    } else {
      this._manager.releaseBacking(backing);
    }
  }

  destroy(): void {
    this._manager.releaseBacking(this.backing);
    if (this._pendingRelease !== undefined) {
      this._manager.releaseBacking(this._pendingRelease);
      this._pendingRelease = undefined;
    }
  }

  private _createBacking(bytes: number): ManagedBufferBacking {
    const res = this._manager.tryCreateBacking({
      label: 'nanite scene static',
      size: bytes,
      usage: this._usage,
    });
    if ('reason' in res) {
      throw new RangeError(`NaniteSceneTable backing rejected (static): ${res.reason}`, { cause: res });
    }
    return res;
  }
}

const WORD_BUF_DIRTY_PAGE_SHIFT = 10; // 1024 u32 words = 4 KiB dirty page granularity

/**
 * Growable 32-bit word GPU storage buffer with 4 KiB dirty-page bitmap tracking
 * and coalesced writeBuffer uploads.
 */
export class GrowableWordBuffer {
  backing: ManagedBufferBacking;
  buffer: GPUBuffer;
  words: Uint32Array<ArrayBuffer>;
  floats: Float32Array<ArrayBuffer>;
  private _dirtyBitmap: Uint32Array;
  private _dirtyPageMin = Infinity;
  private _dirtyPageMax = -1;
  private _needsFullUpload = false;
  private _fullUploadEnd = 0;
  private _writtenExtent = 0;
  private _pendingRelease: ManagedBufferBacking | undefined;

  constructor(
    private readonly _manager: GpuBufferManager,
    private readonly _label: string,
    initialWords: number,
    private readonly _usage: GPUBufferUsageFlags,
    private readonly _onGrow: () => void
  ) {
    const cap = Math.max(16, initialWords);
    const ab = new ArrayBuffer(cap * 4);
    this.words = new Uint32Array(ab);
    this.floats = new Float32Array(ab);
    this._dirtyBitmap = new Uint32Array(
      Math.max(1, Math.ceil(Math.ceil(cap / (1 << WORD_BUF_DIRTY_PAGE_SHIFT)) / 32))
    );
    this.backing = this._createBacking(cap * 4);
    this.buffer = this.backing.resource.resource!;
  }

  get wordCapacity(): number {
    return this.words.length;
  }

  ensureWords(neededWords: number, liveExtentWords: number): void {
    if (neededWords <= this.words.length) {
      return;
    }
    let nextCap = this.words.length;
    while (nextCap < neededWords) {
      nextCap *= 2;
    }
    const nextAb = new ArrayBuffer(nextCap * 4);
    const nextWords = new Uint32Array(nextAb);
    nextWords.set(this.words.subarray(0, Math.min(liveExtentWords, this.words.length)));
    const nextBacking = this._createBacking(nextCap * 4);
    if (this._pendingRelease !== undefined) {
      // Intermediate unsubmitted buffer has never been seen by committed GPU commands; safe to release immediately.
      this._manager.releaseBacking(this.backing);
    } else {
      this._pendingRelease = this.backing;
    }
    this.backing = nextBacking;
    this.buffer = nextBacking.resource.resource!;
    this.words = nextWords;
    this.floats = new Float32Array(nextAb);
    const nextBitmapWords = Math.max(
      1,
      Math.ceil(Math.ceil(nextCap / (1 << WORD_BUF_DIRTY_PAGE_SHIFT)) / 32)
    );
    if (nextBitmapWords > this._dirtyBitmap.length) {
      this._dirtyBitmap = new Uint32Array(nextBitmapWords);
    } else {
      this._dirtyBitmap.fill(0);
    }
    this._dirtyPageMin = Infinity;
    this._dirtyPageMax = -1;
    const markEnd = Math.max(liveExtentWords, Math.min(this._writtenExtent, nextCap));
    if (markEnd > 0) {
      this._needsFullUpload = true;
      this._fullUploadEnd = Math.max(this._fullUploadEnd, markEnd);
    }
    this._onGrow();
  }

  markDirty(startWord: number, endWord: number): void {
    if (endWord <= startWord) {
      return;
    }
    if (endWord > this._writtenExtent) {
      this._writtenExtent = endWord;
    }
    if (this._needsFullUpload) {
      if (endWord > this._fullUploadEnd) {
        this._fullUploadEnd = endWord;
      }
      return;
    }
    const firstPage = startWord >>> WORD_BUF_DIRTY_PAGE_SHIFT;
    const lastPage = (endWord - 1) >>> WORD_BUF_DIRTY_PAGE_SHIFT;
    if (firstPage < this._dirtyPageMin) {
      this._dirtyPageMin = firstPage;
    }
    if (lastPage > this._dirtyPageMax) {
      this._dirtyPageMax = lastPage;
    }
    const firstWord = firstPage >>> 5;
    const lastWord = lastPage >>> 5;
    if (firstWord === lastWord) {
      const count = lastPage - firstPage + 1;
      const mask = count === 32 ? 0xffffffff : (((1 << count) - 1) << (firstPage & 31)) >>> 0;
      this._dirtyBitmap[firstWord] = (this._dirtyBitmap[firstWord]! | mask) >>> 0;
      return;
    }
    const headMask = (0xffffffff << (firstPage & 31)) >>> 0;
    this._dirtyBitmap[firstWord] = (this._dirtyBitmap[firstWord]! | headMask) >>> 0;
    for (let w = firstWord + 1; w < lastWord; w++) {
      this._dirtyBitmap[w] = 0xffffffff;
    }
    const tailShift = (lastPage & 31) + 1;
    const tailMask = tailShift === 32 ? 0xffffffff : ((1 << tailShift) - 1) >>> 0;
    this._dirtyBitmap[lastWord] = (this._dirtyBitmap[lastWord]! | tailMask) >>> 0;
  }

  flush(queue: GPUQueue): boolean {
    const totalWords = this.words.length;
    if (this._needsFullUpload) {
      this._needsFullUpload = false;
      const end = Math.min(totalWords, this._fullUploadEnd);
      this._fullUploadEnd = 0;
      this._dirtyPageMin = Infinity;
      this._dirtyPageMax = -1;
      if (end > 0) {
        queue.writeBuffer(this.buffer, 0, this.words.buffer, 0, end * 4);
        if (end > this._writtenExtent) {
          this._writtenExtent = end;
        }
        return true;
      }
      return false;
    }
    if (this._dirtyPageMin > this._dirtyPageMax) {
      return false;
    }
    const startPage = this._dirtyPageMin;
    const endPage = this._dirtyPageMax;
    this._dirtyPageMin = Infinity;
    this._dirtyPageMax = -1;

    const minWordIdx = startPage >>> 5;
    const maxWordIdx = Math.min(this._dirtyBitmap.length - 1, endPage >>> 5);
    let uploaded = false;
    let runStart = -1;
    let runEnd = -1;
    const emitRun = (sPage: number, ePage: number) => {
      const sWord = sPage << WORD_BUF_DIRTY_PAGE_SHIFT;
      const eWord = Math.min(totalWords, (ePage + 1) << WORD_BUF_DIRTY_PAGE_SHIFT);
      if (eWord > sWord) {
        queue.writeBuffer(this.buffer, sWord * 4, this.words.buffer, sWord * 4, (eWord - sWord) * 4);
        if (eWord > this._writtenExtent) {
          this._writtenExtent = eWord;
        }
        uploaded = true;
      }
    };
    for (let wIdx = minWordIdx; wIdx <= maxWordIdx; wIdx++) {
      let bits = this._dirtyBitmap[wIdx]!;
      if (bits === 0) {
        if (runStart !== -1) {
          emitRun(runStart, runEnd);
          runStart = -1;
        }
        continue;
      }
      this._dirtyBitmap[wIdx] = 0;
      const basePage = wIdx << 5;
      while (bits !== 0) {
        const lsb = bits & -bits;
        const bit = 31 - Math.clz32(lsb);
        bits ^= lsb;
        const page = basePage + bit;
        if (runStart === -1) {
          runStart = page;
          runEnd = page;
        } else if (page === runEnd + 1) {
          runEnd = page;
        } else {
          emitRun(runStart, runEnd);
          runStart = page;
          runEnd = page;
        }
      }
    }
    if (runStart !== -1) {
      emitRun(runStart, runEnd);
    }
    return uploaded;
  }

  takePendingRelease(): ManagedBufferBacking | undefined {
    const release = this._pendingRelease;
    this._pendingRelease = undefined;
    return release;
  }

  restorePendingRelease(backing: ManagedBufferBacking): void {
    if (this._pendingRelease === undefined) {
      this._pendingRelease = backing;
    } else {
      this._manager.releaseBacking(backing);
    }
  }

  destroy(): void {
    this._manager.releaseBacking(this.backing);
    if (this._pendingRelease !== undefined) {
      this._manager.releaseBacking(this._pendingRelease);
      this._pendingRelease = undefined;
    }
  }

  private _createBacking(bytes: number): ManagedBufferBacking {
    const res = this._manager.tryCreateBacking({
      label: this._label,
      size: bytes,
      usage: this._usage,
    });
    if ('reason' in res) {
      throw new RangeError(`NaniteSceneTable backing rejected (${this._label}): ${res.reason}`, {
        cause: res,
      });
    }
    return res;
  }
}
