import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type {
  ModelColorMode,
  NormalizedModelHighlightStyle,
  NormalizedModelOutlineStyle,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import { OutlineGroupRegistry, type OutlineGroupRecord } from '../../model/OutlineGroupRegistry.js';
import { FreeSpanAllocator } from './FreeSpanAllocator.js';

export const NANITE_STYLE_RECORD_WORDS = 12;

export const NANITE_STYLE_FLAG_HIDDEN = 1;
export const NANITE_STYLE_FLAG_HAS_COLOR = 2;
export const NANITE_STYLE_FLAG_COLOR_TINT = 4;
export const NANITE_STYLE_FLAG_HAS_ALPHA = 8;
export const NANITE_STYLE_FLAG_HAS_HIGHLIGHT = 16;
export const NANITE_STYLE_FLAG_ALPHA_ZERO = 32;
export const NANITE_STYLE_FLAG_TRANSLUCENT = 64;
export const NANITE_STYLE_FLAG_OUTLINE = 128;
export const NANITE_STYLE_FLAG_OUTLINE_XRAY = 256;
export const NANITE_STYLE_FLAG_DESTROYED = 512;

export const NANITE_INST_FLAG_BLEND = 1;
export const NANITE_INST_FLAG_INSTANCE_STYLE = 2;
export const NANITE_INST_FLAG_FEATURE_STYLE = 4;
export const NANITE_INST_FLAG_MIXED_TRANSLUCENT = 8;
export const NANITE_INST_FLAG_OUTLINE = 16;
export const NANITE_INST_FLAG_OUTLINE_XRAY = 32;
export const NANITE_INST_FLAG_FEATURE_TRANSFORM = 64;

export const NANITE_FEATURE_HEADER_WORDS = 4;
export const NANITE_FEATURE_TRANSFORM_SLOT_WORDS = 12;
export const NANITE_FEATURE_TRANSFORM_STRIDE_WORDS = 24;

const INITIAL_ARENA_WORDS = 4096; // 16 KiB idle footprint
const HEADER_WORDS = 4;
const DIRTY_PAGE_SHIFT = 10; // 1024 u32 words = 4 KiB dirty granularity
const DIRTY_PAGE_WORDS = 1 << DIRTY_PAGE_SHIFT;

export type { OutlineGroupRecord };

export interface ResolvedGpuStyle {
  /** Runtime-owned visibility overlay, independent of all user style layers. */
  readonly destroyed?: boolean | undefined;
  readonly show?: boolean | undefined;
  readonly color?: readonly [number, number, number] | undefined;
  readonly colorMode?: ModelColorMode | undefined;
  readonly alpha?: number | undefined;
  readonly highlight?: NormalizedModelHighlightStyle | undefined;
  readonly outline?: NormalizedModelOutlineStyle | undefined;
}

export interface DecodedClusterFeatureBinding {
  readonly clusterId: number;
  readonly featureMeta: number;
  readonly featureDataByteOffset: number;
  readonly poolSpanWord: number;
  readonly poolSpanLength: number;
}

/**
 * Single-binding GPU arena storing on-demand StyleRecords, per-tile localId->styleOffset maps,
 * and decoded MZFT per-cluster feature ID spans (mode 1/2), plus deduplicated outline group styles.
 * Guarantees at most 1 read-only-storage binding across all Nanite passes (WebGPU 1.0 Core <= 8 limit).
 */
export class NaniteFeatureStylePool {
  private readonly _manager: GpuBufferManager;
  private _backing: ManagedBufferBacking;
  private _buffer: GPUBuffer;
  private _words: Uint32Array<ArrayBuffer>;
  private _floats: Float32Array<ArrayBuffer>;
  private readonly _alloc: FreeSpanAllocator;
  private _dirtyBitmap: Uint32Array;
  private _dirtyPageMin = Infinity;
  private _dirtyPageMax = -1;
  private _highWaterWord = HEADER_WORDS;
  private readonly _gpuOwnedSpans = new Map<number, number>();
  private readonly _cachedGpuSkips: { start: number; end: number }[] = [];
  private _gpuSkipsDirty = false;
  private _pendingRelease: ManagedBufferBacking[] = [];
  private _pendingGpuMigration:
    | {
        readonly oldBacking: ManagedBufferBacking;
        readonly oldWords: number;
        readonly spans: readonly { readonly start: number; readonly length: number }[];
      }
    | undefined;
  private _gpuMigrationEncoded = false;
  private _needsFullUpload = true;
  private _bindingRevision = 0;
  private _growRevision = 0;
  private _destroyed = false;
  private readonly _outlines: OutlineGroupRegistry;

  constructor(
    private readonly _backend: WebGPUBackend,
    outlines: OutlineGroupRegistry = new OutlineGroupRegistry()
  ) {
    this._outlines = outlines;
    const manager = _backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteFeatureStylePool requires an initialized Backend buffer manager.');
    }
    this._manager = manager;
    const ab = new ArrayBuffer(INITIAL_ARENA_WORDS * 4);
    this._words = new Uint32Array(ab);
    this._floats = new Float32Array(ab);
    this._alloc = new FreeSpanAllocator(INITIAL_ARENA_WORDS);
    this._dirtyBitmap = new Uint32Array(
      Math.max(1, Math.ceil((INITIAL_ARENA_WORDS >>> DIRTY_PAGE_SHIFT) / 32))
    );
    // Reserve word [0..HEADER_WORDS) as permanent 0-sentinel header.
    const hdr = this._alloc.allocate(HEADER_WORDS);
    if (hdr !== 0) {
      throw new Error('Failed to reserve featureStyleArena header.');
    }
    this._backing = this._createBacking(INITIAL_ARENA_WORDS * 4);
    this._buffer = this._backing.resource.resource!;
  }

  get buffer(): GPUBuffer {
    return this._buffer;
  }

  get bindingRevision(): number {
    return this._bindingRevision;
  }

  get growRevision(): number {
    return this._growRevision;
  }

  get hasPendingGpuMigration(): boolean {
    return this._pendingGpuMigration !== undefined;
  }

  get hasActiveOutlines(): boolean {
    return this._outlines.hasActiveOutlines;
  }

  get hasActiveXrayOutlines(): boolean {
    return this._outlines.hasActiveXrayOutlines;
  }

  get outlineRevision(): number {
    return this._outlines.revision;
  }

  /** Return all currently referenced outline group descriptors (groupId in 1..255). */
  getOutlineGroups(): readonly OutlineGroupRecord[] {
    return this._outlines.getGroups();
  }

  acquireOutlineGroup(style: NormalizedModelOutlineStyle): number {
    this._requireAlive();
    return this._outlines.acquire(style);
  }

  releaseOutlineGroup(groupId: number): void {
    this._outlines.release(groupId);
  }

  get capacityWords(): number {
    return this._words.length;
  }

  /** Pre-grow the arena in a single allocation before bulk multi-tile transform/MZFT activation. */
  ensureCapacityWords(minTotalWords: number): void {
    this._requireAlive();
    if (minTotalWords <= this._words.length) {
      return;
    }
    const maxWords = Math.floor(
      Math.min(
        this._backend.device.limits.maxBufferSize,
        this._backend.device.limits.maxStorageBufferBindingSize
      ) / 4
    );
    let nextCap = this._words.length;
    while (nextCap < minTotalWords) {
      nextCap *= 2;
    }
    if (nextCap > maxWords && minTotalWords <= maxWords) {
      nextCap = maxWords;
    }
    this._grow(nextCap);
  }

  allocateSpan(wordCount: number): number {
    this._requireAlive();
    if (wordCount <= 0) {
      throw new RangeError('Span wordCount must be positive.');
    }
    let offset = this._alloc.allocate(wordCount);
    if (offset === -1) {
      const maxWords = Math.floor(
        Math.min(
          this._backend.device.limits.maxBufferSize,
          this._backend.device.limits.maxStorageBufferBindingSize
        ) / 4
      );
      const minRequired = this._words.length + wordCount;
      let nextCap = this._words.length;
      while (nextCap - this._words.length < wordCount || nextCap < this._words.length * 2) {
        nextCap *= 2;
      }
      if (nextCap > maxWords && minRequired <= maxWords) {
        nextCap = maxWords;
      }
      this._grow(nextCap);
      offset = this._alloc.allocate(wordCount);
      if (offset === -1) {
        throw new RangeError('Failed to allocate span in NaniteFeatureStylePool.');
      }
    }
    return offset;
  }

  freeSpan(wordOffset: number, wordCount: number): void {
    if (this._destroyed || wordOffset <= 0 || wordCount <= 0) {
      return;
    }
    this._alloc.free(wordOffset, wordCount);
  }

  allocateStyleRecord(): number {
    const off = this.allocateSpan(NANITE_STYLE_RECORD_WORDS);
    this._words.fill(0, off, off + NANITE_STYLE_RECORD_WORDS);
    this._markDirty(off, off + NANITE_STYLE_RECORD_WORDS);
    return off;
  }

  freeStyleRecord(wordOffset: number): void {
    this.freeSpan(wordOffset, NANITE_STYLE_RECORD_WORDS);
  }

  /** Write a fully resolved 12-word StyleRecord at wordOffset. */
  writeStyleRecord(
    wordOffset: number,
    style: ResolvedGpuStyle,
    outlineGroupId: number,
    dirtyFrameSerial: number
  ): void {
    this._requireAlive();
    let flags = 0;
    const f = this._floats;
    const w = this._words;
    if (style.show === false) {
      flags |= NANITE_STYLE_FLAG_HIDDEN;
    }
    if (style.destroyed === true) {
      flags |= NANITE_STYLE_FLAG_DESTROYED;
    }
    if (style.color !== undefined) {
      flags |= NANITE_STYLE_FLAG_HAS_COLOR;
      if (style.colorMode === 'tint') {
        flags |= NANITE_STYLE_FLAG_COLOR_TINT;
      }
      f[wordOffset] = style.color[0];
      f[wordOffset + 1] = style.color[1];
      f[wordOffset + 2] = style.color[2];
    } else {
      f[wordOffset] = 1;
      f[wordOffset + 1] = 1;
      f[wordOffset + 2] = 1;
    }
    if (style.alpha !== undefined) {
      flags |= NANITE_STYLE_FLAG_HAS_ALPHA;
      f[wordOffset + 3] = style.alpha;
      if (style.alpha <= 0) {
        flags |= NANITE_STYLE_FLAG_ALPHA_ZERO;
      } else if (style.alpha < 1) {
        flags |= NANITE_STYLE_FLAG_TRANSLUCENT;
      }
    } else {
      f[wordOffset + 3] = 1;
    }
    if (style.highlight !== undefined) {
      flags |= NANITE_STYLE_FLAG_HAS_HIGHLIGHT;
      const intensity = style.highlight.intensity;
      f[wordOffset + 4] = style.highlight.color[0] * intensity;
      f[wordOffset + 5] = style.highlight.color[1] * intensity;
      f[wordOffset + 6] = style.highlight.color[2] * intensity;
      f[wordOffset + 7] = style.highlight.blend;
    } else {
      f[wordOffset + 4] = 0;
      f[wordOffset + 5] = 0;
      f[wordOffset + 6] = 0;
      f[wordOffset + 7] = 0;
    }
    if (outlineGroupId > 0 && style.show !== false && !style.destroyed) {
      flags |= NANITE_STYLE_FLAG_OUTLINE;
      if (style.outline?.xray) {
        flags |= NANITE_STYLE_FLAG_OUTLINE_XRAY;
      }
    }
    w[wordOffset + 8] = flags >>> 0;
    w[wordOffset + 9] = outlineGroupId & 0xff;
    w[wordOffset + 10] = dirtyFrameSerial >>> 0;
    w[wordOffset + 11] = 0;
    this._markDirty(wordOffset, wordOffset + NANITE_STYLE_RECORD_WORDS);
  }

  /** Allocate a 4-word TileFeatureHeader: [styleMapWord, transformTableWord, transformFlags, localCount]. */
  allocateFeatureHeader(localCount: number): number {
    const off = this.allocateSpan(NANITE_FEATURE_HEADER_WORDS);
    this._words[off] = 0;
    this._words[off + 1] = 0;
    this._words[off + 2] = 0;
    this._words[off + 3] = localCount >>> 0;
    this._markDirty(off, off + NANITE_FEATURE_HEADER_WORDS);
    return off;
  }

  updateFeatureHeader(
    headerWord: number,
    styleMapWord: number,
    transformTableWord: number,
    transformFlags: number,
    localCount: number
  ): void {
    this._requireAlive();
    const w = this._words;
    if (
      w[headerWord] !== styleMapWord >>> 0 ||
      w[headerWord + 1] !== transformTableWord >>> 0 ||
      w[headerWord + 2] !== transformFlags >>> 0 ||
      w[headerWord + 3] !== localCount >>> 0
    ) {
      w[headerWord] = styleMapWord >>> 0;
      w[headerWord + 1] = transformTableWord >>> 0;
      w[headerWord + 2] = transformFlags >>> 0;
      w[headerWord + 3] = localCount >>> 0;
      this._markDirty(headerWord, headerWord + NANITE_FEATURE_HEADER_WORDS);
    }
  }

  freeFeatureHeader(headerWord: number): void {
    this.freeSpan(headerWord, NANITE_FEATURE_HEADER_WORDS);
  }

  /**
   * Reserve a GPU-owned double-buffered 3x4 affine matrix table (4-word GPU header + localCount * 24 words).
   * Header words at wordOffset: [activeParity | (prevValid << 1), localCount, 0, 0].
   * CPU flush() skips GPU-owned spans so GPU compute outputs are never overwritten.
   */
  allocateTransformTable(localCount: number): number {
    const words = 4 + Math.max(1, localCount) * NANITE_FEATURE_TRANSFORM_STRIDE_WORDS;
    const off = this.allocateSpan(words);
    this._gpuOwnedSpans.set(off, words);
    this._gpuSkipsDirty = true;
    return off;
  }

  freeTransformTable(wordOffset: number, localCount: number): void {
    if (this._destroyed || wordOffset <= 0) {
      return;
    }
    const words = 4 + Math.max(1, localCount) * NANITE_FEATURE_TRANSFORM_STRIDE_WORDS;
    if (this._gpuOwnedSpans.delete(wordOffset)) {
      this._gpuSkipsDirty = true;
    }
    this.freeSpan(wordOffset, words);
  }

  /** Allocate a zero-initialized localId -> styleWordOffset table for one MZFT set/tile. */
  allocateFeatureMap(localCount: number): number {
    const words = Math.max(1, localCount);
    const off = this.allocateSpan(words);
    this._words.fill(0, off, off + words);
    this._markDirty(off, off + words);
    return off;
  }

  setFeatureMapEntry(mapBaseWord: number, localId: number, styleWordOffset: number): void {
    this._requireAlive();
    const idx = mapBaseWord + localId;
    if (this._words[idx] !== styleWordOffset >>> 0) {
      this._words[idx] = styleWordOffset >>> 0;
      this._markDirty(idx, idx + 1);
    }
  }

  /**
   * Parse a decoded MZFT page (v1 or v2) and upload only non-constant cluster payloads (mode 1/2) into the arena.
   * Mode 0 (constant) clusters (~85% of China Zun) consume 0 arena bytes by inlining localId in featureMeta.
   */
  ingestDecodedMzftPage(
    decodedBytes: ArrayBuffer,
    version: 1 | 2 | 3,
    localCount: number
  ): Map<number, DecodedClusterFeatureBinding> {
    this._requireAlive();
    const isV2Plus = version >= 2;
    const dv = new DataView(decodedBytes);
    const srcBytes = new Uint8Array(decodedBytes);
    const clusterCount = dv.getUint32(0, true);
    const stride = isV2Plus ? 20 : 16;
    if (4 + clusterCount * stride > decodedBytes.byteLength) {
      throw new RangeError('Truncated decoded MZFT page cluster header table.');
    }
    const widthBytes = version === 1 ? 4 : localCount <= 255 ? 1 : localCount <= 65535 ? 2 : 4;
    const widthShift = widthBytes === 1 ? 0 : widthBytes === 2 ? 1 : 2;
    // Two-pass atomic ingestion: validate all headers/payloads first so any malformed record or
    // allocation failure rolls back cleanly without leaking arena spans.
    const parsed: {
      readonly clusterId: number;
      readonly mode: number;
      readonly base: number;
      readonly byteLength: number;
      readonly wordLength: number;
    }[] = new Array(clusterCount);
    const seenClusterIds = new Set<number>();
    for (let i = 0; i < clusterCount; i++) {
      const at = 4 + i * stride;
      const clusterId = dv.getUint32(at, true);
      const triCount = dv.getUint32(at + 4, true);
      const mode = dv.getUint32(at + 8, true);
      const base = dv.getUint32(at + 12, true);
      if (seenClusterIds.has(clusterId)) {
        throw new RangeError(`Duplicate MZFT clusterId ${clusterId} in decoded page.`);
      }
      seenClusterIds.add(clusterId);
      if (mode === 0) {
        parsed[i] = { clusterId, mode, base, byteLength: 0, wordLength: 0 };
        continue;
      }
      if (mode !== 1 && !(isV2Plus && mode === 2)) {
        throw new Error(`Unsupported MZFT cluster feature mode: ${mode}.`);
      }
      const elemCount = isV2Plus ? dv.getUint32(at + 16, true) : triCount;
      const byteLength = elemCount * widthBytes;
      if (base + byteLength > decodedBytes.byteLength) {
        throw new RangeError('MZFT cluster feature payload exceeds decoded page bytes.');
      }
      const wordLength = Math.max(1, (byteLength + 3) >>> 2);
      parsed[i] = { clusterId, mode, base, byteLength, wordLength };
    }

    const out = new Map<number, DecodedClusterFeatureBinding>();
    const allocatedSpans: { word: number; length: number }[] = [];
    try {
      for (let i = 0; i < parsed.length; i++) {
        const rec = parsed[i]!;
        if (rec.mode === 0) {
          const inlineId = rec.base === 0xffffffff || rec.base >= 0x1fffffff ? 0x1fffffff : rec.base;
          out.set(rec.clusterId, {
            clusterId: rec.clusterId,
            featureMeta: (0x80000000 | inlineId) >>> 0,
            featureDataByteOffset: 0,
            poolSpanWord: 0,
            poolSpanLength: 0,
          });
          continue;
        }
        const spanWord = this.allocateSpan(rec.wordLength);
        allocatedSpans.push({ word: spanWord, length: rec.wordLength });
        const dstByteOffset = spanWord * 4;
        const dstBytes = new Uint8Array(this._words.buffer, dstByteOffset, rec.wordLength * 4);
        dstBytes.fill(0);
        dstBytes.set(srcBytes.subarray(rec.base, rec.base + rec.byteLength), 0);
        this._markDirty(spanWord, spanWord + rec.wordLength);
        const featureMeta = (0x80000000 | ((rec.mode & 3) << 29) | ((widthShift & 3) << 27)) >>> 0;
        out.set(rec.clusterId, {
          clusterId: rec.clusterId,
          featureMeta,
          featureDataByteOffset: dstByteOffset,
          poolSpanWord: spanWord,
          poolSpanLength: rec.wordLength,
        });
      }
    } catch (error) {
      for (const span of allocatedSpans) {
        this.freeSpan(span.word, span.length);
      }
      throw error;
    }
    return out;
  }

  /** Encode constant featureMeta for a geometry-level constant localId (0 arena bytes). */
  static encodeConstantMeta(localId: number | undefined): number {
    if (localId === undefined || localId === 0xffffffff || localId >= 0x1fffffff) {
      return 0;
    }
    return (0x80000000 | localId) >>> 0;
  }

  /**
   * Flush dirty CPU-owned 4 KiB arena pages once per frame without overwriting GPU-owned transform spans.
   * When an arena growth occurred and an encoder is provided, preserves GPU-owned spans via GPU-to-GPU copy
   * so stateful transform tables never re-integrate or lose previous-frame matrices.
   */
  flush(encoder?: GPUCommandEncoder): void {
    this._requireAlive();
    if (this._pendingGpuMigration !== undefined && encoder !== undefined) {
      const mig = this._pendingGpuMigration;
      const oldBuf = mig.oldBacking.resource.resource!;
      for (let i = 0; i < mig.spans.length; i++) {
        const span = mig.spans[i]!;
        const liveLen = this._gpuOwnedSpans.get(span.start);
        if (liveLen === undefined || liveLen <= 0) {
          continue;
        }
        const copyWords = Math.min(span.length, liveLen, mig.oldWords - span.start);
        if (copyWords > 0) {
          encoder.copyBufferToBuffer(oldBuf, span.start * 4, this._buffer, span.start * 4, copyWords * 4);
        }
      }
      this._gpuMigrationEncoded = true;
    }
    if (!this._needsFullUpload && this._dirtyPageMin > this._dirtyPageMax) {
      return;
    }
    const totalWords = this._words.length;
    if (this._gpuSkipsDirty) {
      this._cachedGpuSkips.length = 0;
      for (const [start, len] of this._gpuOwnedSpans) {
        this._cachedGpuSkips.push({ start, end: start + len });
      }
      if (this._cachedGpuSkips.length > 1) {
        this._cachedGpuSkips.sort((a, b) => a.start - b.start);
      }
      this._gpuSkipsDirty = false;
    }
    const skips = this._cachedGpuSkips.length > 0 ? this._cachedGpuSkips : undefined;

    if (this._needsFullUpload) {
      this._needsFullUpload = false;
      if (this._dirtyPageMin <= this._dirtyPageMax) {
        const minWordIdx = this._dirtyPageMin >>> 5;
        const maxWordIdx = Math.min(this._dirtyBitmap.length - 1, this._dirtyPageMax >>> 5);
        this._dirtyBitmap.fill(0, minWordIdx, maxWordIdx + 1);
      }
      this._dirtyPageMin = Infinity;
      this._dirtyPageMax = -1;
      const uploadEnd = Math.min(totalWords, this._highWaterWord);
      if (uploadEnd > 0) {
        this._uploadRangeExcludingSkips(0, uploadEnd, skips);
      }
      return;
    }

    const startPage = this._dirtyPageMin;
    const endPage = this._dirtyPageMax;
    this._dirtyPageMin = Infinity;
    this._dirtyPageMax = -1;

    const minWordIdx = startPage >>> 5;
    const maxWordIdx = Math.min(this._dirtyBitmap.length - 1, endPage >>> 5);
    let runStartPage = -1;
    let runEndPage = -1;

    for (let wIdx = minWordIdx; wIdx <= maxWordIdx; wIdx++) {
      let bits = this._dirtyBitmap[wIdx]!;
      if (bits === 0) {
        if (runStartPage !== -1) {
          this._uploadRangeExcludingSkips(
            runStartPage << DIRTY_PAGE_SHIFT,
            Math.min(totalWords, (runEndPage + 1) << DIRTY_PAGE_SHIFT),
            skips
          );
          runStartPage = -1;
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
        if (runStartPage === -1) {
          runStartPage = page;
          runEndPage = page;
        } else if (page === runEndPage + 1) {
          runEndPage = page;
        } else {
          this._uploadRangeExcludingSkips(
            runStartPage << DIRTY_PAGE_SHIFT,
            Math.min(totalWords, (runEndPage + 1) << DIRTY_PAGE_SHIFT),
            skips
          );
          runStartPage = page;
          runEndPage = page;
        }
      }
    }

    if (runStartPage !== -1) {
      this._uploadRangeExcludingSkips(
        runStartPage << DIRTY_PAGE_SHIFT,
        Math.min(totalWords, (runEndPage + 1) << DIRTY_PAGE_SHIFT),
        skips
      );
    }
  }

  private _uploadRangeExcludingSkips(
    rangeStart: number,
    rangeEnd: number,
    skips: readonly { readonly start: number; readonly end: number }[] | undefined
  ): void {
    if (rangeStart >= rangeEnd) {
      return;
    }
    if (skips === undefined || skips.length === 0) {
      const startByte = rangeStart * 4;
      const byteLen = (rangeEnd - rangeStart) * 4;
      this._backend.device.queue.writeBuffer(this._buffer, startByte, this._words.buffer, startByte, byteLen);
      return;
    }
    let cursor = rangeStart;
    for (let i = 0; i < skips.length; i++) {
      const skip = skips[i]!;
      if (skip.end <= cursor) {
        continue;
      }
      if (skip.start >= rangeEnd) {
        break;
      }
      if (skip.start > cursor) {
        const startByte = cursor * 4;
        const byteLen = (skip.start - cursor) * 4;
        this._backend.device.queue.writeBuffer(
          this._buffer,
          startByte,
          this._words.buffer,
          startByte,
          byteLen
        );
      }
      if (skip.end > cursor) {
        cursor = skip.end;
      }
    }
    if (cursor < rangeEnd) {
      const startByte = cursor * 4;
      const byteLen = (rangeEnd - cursor) * 4;
      this._backend.device.queue.writeBuffer(this._buffer, startByte, this._words.buffer, startByte, byteLen);
    }
  }

  /** Release any superseded backing buffers safely after frame submission settles. */
  settle(submitted = true): void {
    if (!submitted && !this._destroyed) {
      this._gpuMigrationEncoded = false;
      return;
    }
    if (this._pendingGpuMigration !== undefined && (this._gpuMigrationEncoded || this._destroyed)) {
      this._manager.releaseBacking(this._pendingGpuMigration.oldBacking);
      this._pendingGpuMigration = undefined;
      this._gpuMigrationEncoded = false;
    }
    if (this._pendingRelease.length === 0) {
      return;
    }
    for (const backing of this._pendingRelease) {
      this._manager.releaseBacking(backing);
    }
    this._pendingRelease.length = 0;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._gpuOwnedSpans.clear();
    this._cachedGpuSkips.length = 0;
    this._gpuSkipsDirty = false;
    this.settle();
    this._manager.releaseBacking(this._backing);
  }

  private _markDirty(startWord: number, endWord: number): void {
    if (endWord <= startWord) {
      return;
    }
    if (endWord > this._highWaterWord) {
      this._highWaterWord = endWord;
    }
    const firstPage = startWord >>> DIRTY_PAGE_SHIFT;
    const lastPage = (endWord - 1) >>> DIRTY_PAGE_SHIFT;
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

  private _grow(nextWords: number): void {
    const byteSize = nextWords * 4;
    const maxBinding = Math.min(
      this._backend.device.limits.maxBufferSize,
      this._backend.device.limits.maxStorageBufferBindingSize
    );
    if (byteSize > maxBinding) {
      throw new RangeError(
        `NaniteFeatureStylePool requested ${byteSize} bytes exceeding device storage binding limit ${maxBinding}.`
      );
    }
    const nextBacking = this._createBacking(byteSize);
    const ab = new ArrayBuffer(byteSize);
    const nextW = new Uint32Array(ab);
    nextW.set(this._words);
    const oldBacking = this._backing;
    const oldWords = this._words.length;
    this._words = nextW;
    this._floats = new Float32Array(ab);
    this._alloc.grow(nextWords);
    const nextBitmapWords = Math.max(1, Math.ceil(Math.ceil(nextWords / DIRTY_PAGE_WORDS) / 32));
    if (nextBitmapWords > this._dirtyBitmap.length) {
      const nextBitmap = new Uint32Array(nextBitmapWords);
      nextBitmap.set(this._dirtyBitmap);
      this._dirtyBitmap = nextBitmap;
    }
    this._backing = nextBacking;
    this._buffer = nextBacking.resource.resource!;
    if (this._pendingGpuMigration === undefined && this._gpuOwnedSpans.size > 0) {
      const spans: { readonly start: number; readonly length: number }[] = [];
      for (const [start, length] of this._gpuOwnedSpans) {
        if (start + length <= oldWords) {
          spans.push({ start, length });
        }
      }
      if (spans.length > 0) {
        this._pendingGpuMigration = { oldBacking, oldWords, spans };
        this._gpuMigrationEncoded = false;
      } else {
        this._pendingRelease.push(oldBacking);
      }
    } else {
      this._pendingRelease.push(oldBacking);
    }
    this._needsFullUpload = true;
    this._bindingRevision++;
    this._growRevision++;
  }

  private _createBacking(byteSize: number): ManagedBufferBacking {
    const res = this._manager.tryCreateBacking({
      label: 'nanite feature style arena',
      size: byteSize,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    if ('reason' in res) {
      throw new RangeError(`NaniteFeatureStylePool backing rejected: ${res.reason}`, { cause: res });
    }
    return res;
  }

  private _requireAlive(): void {
    if (this._destroyed) {
      throw new Error('NaniteFeatureStylePool is destroyed.');
    }
  }
}
