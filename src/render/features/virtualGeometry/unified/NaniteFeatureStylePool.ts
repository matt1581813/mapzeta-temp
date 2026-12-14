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

export const NANITE_INST_FLAG_BLEND = 1;
export const NANITE_INST_FLAG_INSTANCE_STYLE = 2;
export const NANITE_INST_FLAG_FEATURE_STYLE = 4;
export const NANITE_INST_FLAG_MIXED_TRANSLUCENT = 8;
export const NANITE_INST_FLAG_OUTLINE = 16;
export const NANITE_INST_FLAG_OUTLINE_XRAY = 32;

const INITIAL_ARENA_WORDS = 4096; // 16 KiB idle footprint
const HEADER_WORDS = 4;

export type { OutlineGroupRecord };

export interface ResolvedGpuStyle {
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
  private _dirtyMin = Infinity;
  private _dirtyMax = 0;
  private _pendingRelease: ManagedBufferBacking[] = [];
  private _needsFullUpload = true;
  private _bindingRevision = 0;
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

  allocateSpan(wordCount: number): number {
    this._requireAlive();
    if (wordCount <= 0) {
      throw new RangeError('Span wordCount must be positive.');
    }
    let offset = this._alloc.allocate(wordCount);
    if (offset === -1) {
      let nextCap = this._words.length;
      while (nextCap - this._words.length < wordCount || nextCap < this._words.length * 2) {
        nextCap *= 2;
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
    if (outlineGroupId > 0 && style.show !== false) {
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
    version: 1 | 2,
    localCount: number
  ): Map<number, DecodedClusterFeatureBinding> {
    this._requireAlive();
    const dv = new DataView(decodedBytes);
    const srcBytes = new Uint8Array(decodedBytes);
    const clusterCount = dv.getUint32(0, true);
    const stride = version === 2 ? 20 : 16;
    if (4 + clusterCount * stride > decodedBytes.byteLength) {
      throw new RangeError('Truncated decoded MZFT page cluster header table.');
    }
    const widthBytes = version === 1 ? 4 : localCount <= 255 ? 1 : localCount <= 65535 ? 2 : 4;
    const widthShift = widthBytes === 1 ? 0 : widthBytes === 2 ? 1 : 2;
    const out = new Map<number, DecodedClusterFeatureBinding>();

    for (let i = 0; i < clusterCount; i++) {
      const at = 4 + i * stride;
      const clusterId = dv.getUint32(at, true);
      const triCount = dv.getUint32(at + 4, true);
      const mode = dv.getUint32(at + 8, true);
      const base = dv.getUint32(at + 12, true);
      if (mode === 0) {
        const inlineId = base === 0xffffffff || base >= 0x1fffffff ? 0x1fffffff : base;
        out.set(clusterId, {
          clusterId,
          featureMeta: (0x80000000 | inlineId) >>> 0,
          featureDataByteOffset: 0,
          poolSpanWord: 0,
          poolSpanLength: 0,
        });
        continue;
      }
      if (mode !== 1 && !(version === 2 && mode === 2)) {
        throw new Error(`Unsupported MZFT cluster feature mode: ${mode}.`);
      }
      const elemCount = version === 2 ? dv.getUint32(at + 16, true) : triCount;
      const byteLength = elemCount * widthBytes;
      if (base + byteLength > decodedBytes.byteLength) {
        throw new RangeError('MZFT cluster feature payload exceeds decoded page bytes.');
      }
      const wordLength = Math.max(1, (byteLength + 3) >>> 2);
      const spanWord = this.allocateSpan(wordLength);
      const dstByteOffset = spanWord * 4;
      const dstBytes = new Uint8Array(this._words.buffer, dstByteOffset, wordLength * 4);
      dstBytes.fill(0);
      dstBytes.set(srcBytes.subarray(base, base + byteLength), 0);
      this._markDirty(spanWord, spanWord + wordLength);
      const featureMeta = (0x80000000 | ((mode & 3) << 29) | ((widthShift & 3) << 27)) >>> 0;
      out.set(clusterId, {
        clusterId,
        featureMeta,
        featureDataByteOffset: dstByteOffset,
        poolSpanWord: spanWord,
        poolSpanLength: wordLength,
      });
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

  /** Flush dirty arena ranges once per frame (0 bytes copied on unchanged frames). */
  flush(): void {
    this._requireAlive();
    if (this._needsFullUpload) {
      this._backend.device.queue.writeBuffer(this._buffer, 0, this._words.buffer, 0, this._words.byteLength);
      this._needsFullUpload = false;
      this._dirtyMin = Infinity;
      this._dirtyMax = 0;
      return;
    }
    if (this._dirtyMin < this._dirtyMax) {
      const startByte = this._dirtyMin * 4;
      const byteLen = (this._dirtyMax - this._dirtyMin) * 4;
      this._backend.device.queue.writeBuffer(this._buffer, startByte, this._words.buffer, startByte, byteLen);
      this._dirtyMin = Infinity;
      this._dirtyMax = 0;
    }
  }

  /** Release any superseded backing buffers safely after frame submission settles. */
  settle(): void {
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
    this.settle();
    this._manager.releaseBacking(this._backing);
  }

  private _markDirty(startWord: number, endWord: number): void {
    if (startWord < this._dirtyMin) {
      this._dirtyMin = startWord;
    }
    if (endWord > this._dirtyMax) {
      this._dirtyMax = endWord;
    }
  }

  private _grow(nextWords: number): void {
    const ab = new ArrayBuffer(nextWords * 4);
    const nextW = new Uint32Array(ab);
    nextW.set(this._words);
    this._words = nextW;
    this._floats = new Float32Array(ab);
    this._alloc.grow(nextWords);
    const oldBacking = this._backing;
    this._backing = this._createBacking(nextWords * 4);
    this._buffer = this._backing.resource.resource!;
    this._pendingRelease.push(oldBacking);
    this._needsFullUpload = true;
    this._bindingRevision++;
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
