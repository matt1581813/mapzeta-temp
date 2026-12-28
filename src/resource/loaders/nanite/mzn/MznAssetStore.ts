/**
 * Resource Worker `MZN v1` asset & streaming page store.
 *
 * Implements the 2-layer cache-first + Range-coalescing architecture:
 *   1. Check bounded RAM compressed-page LRU (`24 MiB`) to absorb LRU pool thrash.
 *   2. Check OPFS/IndexedDB persistent per-page model-block cache keyed strictly by
 *      canonical `(modelId, "p:" + globalPageId)` (NEVER keyed by coalesced Range).
 *   3. Coalesce ONLY Cache Miss pages within the same pack when `gap <= 16 KiB` and
 *      `span <= coalesceTargetBytes` (configurable `128 KiB | 256 KiB`, hard cap `384 KiB`).
 *   4. Enforce strict `HTTP 206` + `Content-Range` verification for Range fetches so a
 *      misconfigured server returning `200 OK` cannot cause multi-lane full-pack floods.
 *   5. Split individual `MZPG` pages back into RAM LRU + OPFS batch cache, decode and
 *      pre-pack into 16 KiB `ChunkBank` buffers ready for zero-copy `MessagePort` transfer.
 */

import type { BlobCacheBinding } from '../../../cache/ResourceBlobCache.js';
import type { ModelCacheIdentity } from '../../../cache/IndexedBlobStore.js';
import type { BlobCacheTicket } from '../../../../shared/data/CacheData.js';
import { ResourceRequestError } from '../../../../shared/data/ResourceRequest.js';
import {
  DEFAULT_TRANSIENT_RETRY_ATTEMPTS,
  isAbortError,
  isPermanentHttpFailure,
  isTransientHttpStatus,
  sleepWithAbort,
  transientRetryDelayMs,
} from '../../../../shared/data/RequestRetryPolicy.js';
import {
  MZN_PACK_INLINE_ROOT,
  MZDR_CLUSTER_META_FULL_LEAF,
  parseMznRootBin,
  readMznManifest,
  type MznManifest,
  type MznPageDirectoryEntry,
  type MznPrepackedPage,
  type ParsedMznRoot,
} from '../../../../shared/nanite/MznFormat.js';
import type {
  MznCloseAssetResult,
  MznFailedPage,
  MznFetchPagesResult,
  MznOpenAssetResult,
  MznStreamRequest,
  MznStreamResult,
} from '../../../../shared/nanite/MznProtocol.js';
import { decodeAndPrepackMzpgPage, expandMzrtRootBuffer } from './decodeMzpg.js';
import { MznDecodePool, type MznDecodePageInput } from './MznDecodePool.js';
export { expandMzrtRootBuffer };

const MAX_RAM_LRU_BYTES = 24 * 1024 * 1024;
const COALESCE_MAX_GAP_BYTES = 16 * 1024;
const COALESCE_HARD_CAP_BYTES = 384 * 1024;
const MAX_FULL_FALLBACK_200_BYTES = 512 * 1024;
const DEFAULT_COALESCE_TARGET_BYTES = 256 * 1024;
const CACHE_WRITE_IDLE_MS = 60;
const CACHE_WRITE_CHUNK_SIZE = 64;
const CACHE_WRITE_CHUNK_INTERVAL_MS = 8;
const CACHE_WRITE_BUSY_RETRY_MS = 16;
const CACHE_WRITE_MAX_BYTES = 96 * 1024 * 1024;
const CACHE_WRITE_MAX_ENTRIES = 4096;

interface DeferredCacheWrite {
  readonly assetId: string;
  readonly binding: BlobCacheBinding;
  readonly model: ModelCacheIdentity;
  readonly blockId: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly ticket: BlobCacheTicket;
  readonly ttlMs: number;
}

interface RamPageEntry {
  readonly key: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

interface MeshExtractionMeta {
  readonly localPageCount: number;
  readonly globalPageStart: number;
  readonly pageClusterCounts: readonly number[];
  readonly fullLeafBits: Uint32Array;
  fullLeafClustersByPage: ReadonlyMap<number, ReadonlySet<number>> | undefined;
}

export interface MznMeshExtractionInfo {
  readonly resolvedAssetId: string;
  readonly localPageCount: number;
  readonly globalPageStart: number;
  readonly pageClusterCounts: readonly number[];
  readonly fullLeafClustersByPage: ReadonlyMap<number, ReadonlySet<number>>;
}

interface OpenedMznAsset {
  readonly assetId: string;
  readonly manifestUrl: string;
  readonly manifest: MznManifest;
  readonly packUrls: readonly string[];
  readonly packByteLengths: readonly number[];
  readonly pageDirectory: readonly MznPageDirectoryEntry[];
  readonly meshExtraction: readonly MeshExtractionMeta[];
  readonly rootInlinePages: ReadonlyMap<number, Uint8Array<ArrayBuffer>>;
  readonly cacheBinding: BlobCacheBinding | undefined;
  readonly cacheModel: ModelCacheIdentity | undefined;
  readonly defaultCoalesceBytes: number;
}

interface MissPageItem {
  readonly entry: MznPageDirectoryEntry;
  readonly blockId: string;
  readonly ramKey: string;
  readonly ticket: BlobCacheTicket | undefined;
  readonly ttlMs: number;
}

interface CoalescedSpan {
  readonly packIndex: number;
  readonly startByte: number;
  readonly endByte: number; // inclusive
  readonly isWholeFile: boolean;
  readonly items: MissPageItem[];
}

function resolveRelativeUrl(baseUrl: string, relUri: string): string {
  try {
    return new URL(relUri, baseUrl).href;
  } catch {
    const slash = baseUrl.lastIndexOf('/');
    return slash >= 0 ? baseUrl.slice(0, slash + 1) + relUri : relUri;
  }
}

function clampCoalesceTarget(value: number | undefined, fallback: number): number {
  const target = value ?? fallback;
  return Math.min(COALESCE_HARD_CAP_BYTES, Math.max(64 * 1024, Math.floor(target)));
}

function awaitPromiseWithAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (!settled) {
        settled = true;
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        if (!settled) {
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        }
      },
      () => {
        if (!settled) {
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        }
      }
    );
  });
}

export class MznAssetStore {
  private readonly _assets = new Map<string, OpenedMznAsset>();
  private readonly _ramLru = new Map<string, RamPageEntry>();
  private readonly _decodePool = new MznDecodePool();
  private readonly _pendingCacheWrites: DeferredCacheWrite[] = [];
  private _pendingCacheWriteBytes = 0;
  private _cacheFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private _activeFetchCount = 0;
  private _ramLruBytes = 0;
  private _nextAssetSeq = 1;
  private _openDecodeTail: Promise<void> = Promise.resolve();
  private _releaseChannel: MessageChannel | undefined;
  private readonly _pendingDecodeReleases: (() => void)[] = [];

  clear(): void {
    this._flushAllCacheWritesNow();
    if (this._cacheFlushTimer !== undefined) {
      clearTimeout(this._cacheFlushTimer);
      this._cacheFlushTimer = undefined;
    }
    this._pendingCacheWrites.length = 0;
    this._pendingCacheWriteBytes = 0;
    if (this._releaseChannel !== undefined) {
      const pending = this._pendingDecodeReleases.splice(0);
      for (const fn of pending) {
        fn();
      }
      this._releaseChannel.port1.onmessage = null;
      this._releaseChannel.port1.close();
      this._releaseChannel.port2.close();
      this._releaseChannel = undefined;
    }
    this._decodePool.destroy();
    this._assets.clear();
    this._ramLru.clear();
    this._ramLruBytes = 0;
  }

  /** Return per-mesh FULL_LEAF metadata for fracture extraction without extra network I/O. */
  getMeshExtractionInfo(
    assetId: string,
    manifestUrl: string,
    meshIndex: number,
    signal: AbortSignal
  ): Promise<MznMeshExtractionInfo> {
    signal.throwIfAborted();
    let asset = this._assets.get(assetId);
    if (asset === undefined) {
      for (const candidate of this._assets.values()) {
        if (candidate.manifestUrl === manifestUrl) {
          asset = candidate;
          break;
        }
      }
    }
    if (asset === undefined) {
      return Promise.reject(new Error(`Unknown or closed MZN asset '${assetId}' (${manifestUrl}).`));
    }
    const meta = asset.meshExtraction[meshIndex];
    if (meta === undefined) {
      return Promise.reject(
        new RangeError(`MZN meshIndex ${meshIndex} out of range (${asset.meshExtraction.length}).`)
      );
    }
    let fullLeafClustersByPage = meta.fullLeafClustersByPage;
    if (fullLeafClustersByPage === undefined) {
      const built = new Map<number, Set<number>>();
      const bits = meta.fullLeafBits;
      let clusterCursor = 0;
      for (let lp = 0; lp < meta.localPageCount; lp++) {
        const count = meta.pageClusterCounts[lp]!;
        let leafSet: Set<number> | undefined;
        for (let lc = 0; lc < count; lc++) {
          const idx = clusterCursor + lc;
          if ((bits[idx >>> 5]! & (1 << (idx & 31))) !== 0) {
            if (leafSet === undefined) {
              leafSet = new Set<number>();
            }
            leafSet.add(lc);
          }
        }
        clusterCursor += count;
        if (leafSet !== undefined) {
          built.set(lp, leafSet);
        }
      }
      meta.fullLeafClustersByPage = built;
      fullLeafClustersByPage = built;
    }
    return Promise.resolve({
      resolvedAssetId: asset.assetId,
      localPageCount: meta.localPageCount,
      globalPageStart: meta.globalPageStart,
      pageClusterCounts: meta.pageClusterCounts,
      fullLeafClustersByPage,
    });
  }

  /** Read raw compressed `MZPG` bytes for a single page (inline root, RAM LRU, OPFS, or HTTP Range). */
  async readRawPageBytes(
    assetId: string,
    globalPageId: number,
    signal: AbortSignal
  ): Promise<Uint8Array<ArrayBuffer>> {
    signal.throwIfAborted();
    const asset = this._assets.get(assetId);
    if (asset === undefined) {
      throw new Error(`Unknown or closed MZN assetId: ${assetId}`);
    }
    const entry = asset.pageDirectory[globalPageId];
    if (entry === undefined) {
      throw new RangeError(`MZN globalPageId ${globalPageId} out of bounds.`);
    }
    if (entry.packIndex === MZN_PACK_INLINE_ROOT) {
      const inline = asset.rootInlinePages.get(globalPageId);
      if (inline !== undefined) {
        return inline;
      }
      throw new Error(`MZN inline root page ${globalPageId} was not retained for extraction.`);
    }
    const blockId = `p:${entry.globalPageId}`;
    const ramKey = `${asset.assetId}/${blockId}`;
    const ramHit = this._getRamPage(ramKey);
    if (ramHit !== undefined) {
      return ramHit;
    }
    let ticket: BlobCacheTicket | undefined;
    let ttlMs = 0;
    if (asset.cacheBinding !== undefined && asset.cacheModel !== undefined) {
      const opfsHit = await asset.cacheBinding.readCachedModelBlock(
        asset.cacheModel,
        blockId,
        entry.compressedBytes
      );
      signal.throwIfAborted();
      if (opfsHit.hit && opfsHit.bytes !== undefined) {
        const view = new Uint8Array(opfsHit.bytes);
        this._putRamPage(ramKey, view);
        return view;
      }
      ticket = opfsHit.ticket;
      ttlMs = opfsHit.ttlMs;
    }
    const packLen = asset.packByteLengths[entry.packIndex] ?? 0;
    const isWholeFile =
      asset.manifest.streaming.packMode === 'discrete' ||
      (entry.byteOffset === 0 && entry.compressedBytes === packLen);
    const url = asset.packUrls[entry.packIndex]!;
    const bytes = await this._fetchSpanBytes(
      url,
      packLen,
      entry.byteOffset,
      entry.byteOffset + entry.compressedBytes - 1,
      isWholeFile,
      signal
    );
    this._putRamPage(ramKey, bytes);
    if (
      asset.cacheBinding !== undefined &&
      asset.cacheModel !== undefined &&
      ticket !== undefined &&
      ttlMs > 0
    ) {
      asset.cacheBinding.storeCachedModelBlock(asset.cacheModel, blockId, bytes, ticket, ttlMs, signal);
    }
    return bytes;
  }

  private async _fetchWithTransientRetry(
    url: string,
    init: RequestInit,
    signal: AbortSignal
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const resp = await fetch(url, { ...init, signal });
        if (resp.ok) {
          return resp;
        }
        if (
          attempt >= DEFAULT_TRANSIENT_RETRY_ATTEMPTS ||
          signal.aborted ||
          !isTransientHttpStatus(resp.status)
        ) {
          await resp.body?.cancel().catch(() => undefined);
          throw new ResourceRequestError(resp.status);
        }
        await resp.body?.cancel().catch(() => undefined);
      } catch (error) {
        if (
          error instanceof ResourceRequestError ||
          attempt >= DEFAULT_TRANSIENT_RETRY_ATTEMPTS ||
          signal.aborted ||
          isAbortError(error)
        ) {
          throw error;
        }
      }
      if (!(await sleepWithAbort(transientRetryDelayMs(attempt), signal))) {
        signal.throwIfAborted();
      }
    }
  }

  private async _fetchSpanBytes(
    url: string,
    packLen: number,
    startByte: number,
    endByte: number,
    isWholeFile: boolean,
    signal: AbortSignal
  ): Promise<Uint8Array<ArrayBuffer>> {
    const expectedSpanBytes = endByte - startByte + 1;
    if (isWholeFile) {
      const resp = await this._fetchWithTransientRetry(url, {}, signal);
      const ab = await resp.arrayBuffer();
      if (ab.byteLength !== expectedSpanBytes) {
        throw new RangeError(
          `MZN discrete pack size mismatch (${ab.byteLength} !== ${expectedSpanBytes}): ${url}`
        );
      }
      return new Uint8Array(ab);
    }
    const rangeHeader = `bytes=${startByte}-${endByte}`;
    const resp = await this._fetchWithTransientRetry(url, { headers: { Range: rangeHeader } }, signal);
    if (resp.status === 206) {
      const cr = resp.headers.get('content-range');
      if (cr !== null) {
        const prefix = `bytes ${startByte}-${endByte}/`;
        if (!cr.startsWith(prefix)) {
          throw new RangeError(`MZN Content-Range mismatch: got '${cr}', expected '${prefix}*'.`);
        }
      }
      const ab = await resp.arrayBuffer();
      if (ab.byteLength !== expectedSpanBytes) {
        throw new RangeError(`MZN Range truncated (${ab.byteLength} !== ${expectedSpanBytes}): ${url}`);
      }
      return new Uint8Array(ab);
    }
    if (resp.status === 200) {
      const contentLen = Number(resp.headers.get('content-length') ?? packLen);
      if (contentLen > MAX_FULL_FALLBACK_200_BYTES) {
        await resp.body?.cancel();
        throw new Error(
          `MZN server ignored Range header (HTTP 200 on ${contentLen} B pack); aborting to prevent bandwidth flood: ${url}`
        );
      }
      const ab = await resp.arrayBuffer();
      if (endByte + 1 > ab.byteLength) {
        throw new RangeError(`MZN HTTP 200 fallback shorter than requested range: ${url}`);
      }
      return new Uint8Array(ab.slice(startByte, endByte + 1));
    }
    throw new ResourceRequestError(resp.status);
  }

  async execute(
    request: MznStreamRequest,
    resolveCacheBinding: ((sourceId: string) => BlobCacheBinding | undefined) | undefined,
    signal: AbortSignal
  ): Promise<MznStreamResult> {
    if (request.action === 'openAsset') {
      return this._openAsset(request, resolveCacheBinding, signal);
    }
    if (request.action === 'fetchPages') {
      return this._fetchPages(request, signal);
    }
    return this._closeAsset(request.assetId);
  }

  private _enqueueCacheWrite(item: DeferredCacheWrite): void {
    if (
      item.ttlMs <= 0 ||
      item.bytes.byteLength === 0 ||
      this._pendingCacheWrites.length >= CACHE_WRITE_MAX_ENTRIES ||
      this._pendingCacheWriteBytes + item.bytes.byteLength > CACHE_WRITE_MAX_BYTES
    ) {
      return;
    }
    this._pendingCacheWrites.push(item);
    this._pendingCacheWriteBytes += item.bytes.byteLength;
    this._scheduleCacheWriteFlush(CACHE_WRITE_IDLE_MS);
  }

  private _scheduleCacheWriteFlush(delayMs: number): void {
    if (this._pendingCacheWrites.length === 0) {
      return;
    }
    if (this._cacheFlushTimer !== undefined) {
      clearTimeout(this._cacheFlushTimer);
    }
    this._cacheFlushTimer = setTimeout(() => {
      this._cacheFlushTimer = undefined;
      this._drainCacheWriteChunk();
    }, delayMs);
  }

  private _drainCacheWriteChunk(): void {
    if (this._pendingCacheWrites.length === 0) {
      return;
    }
    // Defer OPFS/IDB write transactions while active page fetches are streaming so exclusive
    // storage locks never stall in-flight cache reads or batch scheduling.
    if (this._activeFetchCount > 0 && this._pendingCacheWriteBytes < CACHE_WRITE_MAX_BYTES * 0.75) {
      this._scheduleCacheWriteFlush(CACHE_WRITE_IDLE_MS);
      return;
    }
    const count = Math.min(CACHE_WRITE_CHUNK_SIZE, this._pendingCacheWrites.length);
    let busy = false;
    for (let i = 0; i < count; i++) {
      const item = this._pendingCacheWrites[0]!;
      const outcome = item.binding.storeCachedModelBlock(
        item.model,
        item.blockId,
        item.bytes,
        item.ticket,
        item.ttlMs
      );
      if (outcome === 'busy') {
        busy = true;
        break;
      }
      this._pendingCacheWrites.shift();
      this._pendingCacheWriteBytes = Math.max(0, this._pendingCacheWriteBytes - item.bytes.byteLength);
    }
    if (this._pendingCacheWrites.length > 0) {
      this._scheduleCacheWriteFlush(busy ? CACHE_WRITE_BUSY_RETRY_MS : CACHE_WRITE_CHUNK_INTERVAL_MS);
    }
  }

  private _flushCacheWritesForAsset(assetId: string): void {
    if (this._pendingCacheWrites.length === 0) {
      return;
    }
    let writeIdx = 0;
    let anyBusy = false;
    for (let i = 0; i < this._pendingCacheWrites.length; i++) {
      const item = this._pendingCacheWrites[i]!;
      if (item.assetId === assetId && !anyBusy) {
        const outcome = item.binding.storeCachedModelBlock(
          item.model,
          item.blockId,
          item.bytes,
          item.ticket,
          item.ttlMs
        );
        if (outcome === 'busy') {
          anyBusy = true;
          this._pendingCacheWrites[writeIdx++] = item;
        } else {
          this._pendingCacheWriteBytes = Math.max(0, this._pendingCacheWriteBytes - item.bytes.byteLength);
        }
      } else {
        this._pendingCacheWrites[writeIdx++] = item;
      }
    }
    this._pendingCacheWrites.length = writeIdx;
    if (anyBusy && this._pendingCacheWrites.length > 0) {
      this._scheduleCacheWriteFlush(CACHE_WRITE_BUSY_RETRY_MS);
    }
  }

  private _flushAllCacheWritesNow(): void {
    let writeIdx = 0;
    for (let i = 0; i < this._pendingCacheWrites.length; i++) {
      const item = this._pendingCacheWrites[i]!;
      const outcome = item.binding.storeCachedModelBlock(
        item.model,
        item.blockId,
        item.bytes,
        item.ticket,
        item.ttlMs
      );
      if (outcome === 'busy') {
        this._pendingCacheWrites[writeIdx++] = item;
      } else {
        this._pendingCacheWriteBytes = Math.max(0, this._pendingCacheWriteBytes - item.bytes.byteLength);
      }
    }
    this._pendingCacheWrites.length = writeIdx;
  }

  /**
   * Yield one unthrottled macrotask via MessageChannel (avoids >=1000 ms background-tab
   * clamping of `setTimeout(..., 0)` while still letting posted MessagePort replies flush).
   */
  private _scheduleDecodeRelease(release: () => void): void {
    if (typeof MessageChannel !== 'function') {
      queueMicrotask(release);
      return;
    }
    if (this._releaseChannel === undefined) {
      const channel = new MessageChannel();
      const port1 = channel.port1 as MessagePort & { unref?: () => void };
      const port2 = channel.port2 as MessagePort & { unref?: () => void };
      port1.unref?.();
      port2.unref?.();
      channel.port1.onmessage = () => {
        const next = this._pendingDecodeReleases.shift();
        next?.();
      };
      this._releaseChannel = channel;
    }
    this._pendingDecodeReleases.push(release);
    this._releaseChannel.port2.postMessage(0);
  }

  private _getRamPage(key: string): Uint8Array<ArrayBuffer> | undefined {
    const hit = this._ramLru.get(key);
    if (hit === undefined) {
      return undefined;
    }
    this._ramLru.delete(key);
    this._ramLru.set(key, hit);
    return hit.bytes;
  }

  private _putRamPage(key: string, bytes: Uint8Array<ArrayBuffer>): void {
    const existing = this._ramLru.get(key);
    if (existing !== undefined) {
      this._ramLruBytes -= existing.bytes.byteLength;
      this._ramLru.delete(key);
    }
    if (bytes.byteLength > MAX_RAM_LRU_BYTES) {
      return;
    }
    while (this._ramLruBytes + bytes.byteLength > MAX_RAM_LRU_BYTES && this._ramLru.size > 0) {
      const oldestKey = this._ramLru.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = this._ramLru.get(oldestKey)!;
      this._ramLru.delete(oldestKey);
      this._ramLruBytes -= oldest.bytes.byteLength;
    }
    this._ramLru.set(key, { key, bytes });
    this._ramLruBytes += bytes.byteLength;
  }

  private async _openAsset(
    request: Extract<MznStreamRequest, { action: 'openAsset' }>,
    resolveCacheBinding: ((sourceId: string) => BlobCacheBinding | undefined) | undefined,
    signal: AbortSignal
  ): Promise<MznOpenAssetResult> {
    signal.throwIfAborted();
    const manifestResp = await this._fetchWithTransientRetry(request.manifestUrl, {}, signal);
    const manifestText = await manifestResp.text();
    signal.throwIfAborted();
    const manifest = readMznManifest(JSON.parse(manifestText));
    const rootUrl = resolveRelativeUrl(request.manifestUrl, manifest.root.uri);
    const packUrls = manifest.packs.map((p) => resolveRelativeUrl(request.manifestUrl, p.uri));
    const packByteLengths = manifest.packs.map((p) => p.byteLength);

    const cacheBinding =
      request.cacheSourceId !== undefined && resolveCacheBinding !== undefined
        ? resolveCacheBinding(request.cacheSourceId)
        : undefined;
    const versionKey = `mzn-v1:${manifest.root.byteLength}:${manifest.root.crc32.toString(16)}`;
    const cacheModel =
      cacheBinding !== undefined ? await cacheBinding.registerModel(rootUrl, versionKey) : undefined;
    signal.throwIfAborted();

    let rootBuffer: ArrayBuffer | undefined;
    let rootFromCache = false;
    let rootTicket: BlobCacheTicket | undefined;
    let rootTtlMs = 0;

    if (cacheBinding !== undefined && cacheModel !== undefined) {
      const cached = await cacheBinding.readCachedModelBlock(
        cacheModel,
        'root.bin',
        manifest.root.byteLength
      );
      signal.throwIfAborted();
      if (cached.hit && cached.bytes !== undefined) {
        rootBuffer = cached.bytes;
        rootFromCache = true;
      } else {
        rootTicket = cached.ticket;
        rootTtlMs = cached.ttlMs;
      }
    }

    let deferredRootWrite: Omit<DeferredCacheWrite, 'assetId'> | undefined;
    if (rootBuffer === undefined) {
      const rootResp = await this._fetchWithTransientRetry(rootUrl, {}, signal);
      rootBuffer = await rootResp.arrayBuffer();
      signal.throwIfAborted();
      if (
        cacheBinding !== undefined &&
        cacheModel !== undefined &&
        rootTicket !== undefined &&
        rootTtlMs > 0
      ) {
        deferredRootWrite = {
          binding: cacheBinding,
          model: cacheModel,
          blockId: 'root.bin',
          bytes: new Uint8Array(rootBuffer.slice(0)),
          ticket: rootTicket,
          ttlMs: rootTtlMs,
        };
      }
    }

    // Serialize ONLY the synchronous CPU root decode per asset (after parallel network/OPFS I/O)
    // so the earliest arriving section posts its ready root immediately to Scene Worker (overlapping
    // WebGPU pipeline compilation with subsequent sections' Zstd + Page 0 decode) without spawning
    // nested decode workers during the critical startup pipeline compile window.
    const prevDecode = this._openDecodeTail;
    let releaseDecode!: () => void;
    this._openDecodeTail = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });
    try {
      await awaitPromiseWithAbort(prevDecode, signal);
    } catch (error) {
      // Aborted while waiting: hand off tail release strictly after prevDecode settles
      // so subsequent waiters never overlap with the active predecessor.
      void prevDecode.then(releaseDecode, releaseDecode);
      throw error;
    }
    try {
      signal.throwIfAborted();
      const wireRootBytes = rootBuffer.byteLength;
      rootBuffer = await expandMzrtRootBuffer(rootBuffer, signal);
      // Skip hot-path JS CRC-32 over uncompressed root bodies (HTTP + Zstd framing guard integrity).
      const parsed: ParsedMznRoot = parseMznRootBin(rootBuffer, false);

      // Decode and pre-pack every mesh's always-resident Page 0 zero-copy inline on Resource Worker.
      const rootPageEntries = parsed.pageDirectory.filter(
        (p) => p.localPageIndex === 0 && p.packIndex === MZN_PACK_INLINE_ROOT
      );
      const retainInlinePages =
        manifest.featureSidecar !== undefined || parsed.rootPagesBytes <= 8 * 1024 * 1024;
      const rootInlinePages = new Map<number, Uint8Array<ArrayBuffer>>();
      const rootPages: MznPrepackedPage[] = new Array(rootPageEntries.length);
      for (let i = 0; i < rootPageEntries.length; i++) {
        const entry = rootPageEntries[i]!;
        const pageSlice = new Uint8Array(
          rootBuffer,
          parsed.rootPagesOffset + entry.byteOffset,
          entry.compressedBytes
        );
        if (retainInlinePages) {
          const retainedCopy = new Uint8Array(new ArrayBuffer(entry.compressedBytes));
          retainedCopy.set(pageSlice);
          rootInlinePages.set(entry.globalPageId, retainedCopy);
        }
        rootPages[i] = await decodeAndPrepackMzpgPage(
          pageSlice,
          {
            globalPageId: entry.globalPageId,
            meshIndex: entry.meshIndex,
            localPageIndex: 0,
            fromCache: rootFromCache,
            verifyCrc: false,
          },
          signal
        );
      }

      const meshExtraction: MeshExtractionMeta[] = parsed.meshes.map((mesh, meshIndex) => {
        const dir = parsed.directories[meshIndex]!;
        const pageClusterCounts = new Array<number>(dir.localPageCount);
        const totalClusters = dir.pageClusterOffsets[dir.localPageCount] ?? 0;
        const fullLeafBits = new Uint32Array((totalClusters + 31) >>> 5);
        for (let lp = 0; lp < dir.localPageCount; lp++) {
          const cStart = dir.pageClusterOffsets[lp]!;
          const cEnd = dir.pageClusterOffsets[lp + 1]!;
          pageClusterCounts[lp] = cEnd - cStart;
          for (let c = cStart; c < cEnd; c++) {
            const packedMeta = dir.clusterLodWords[c * 6 + 5]!;
            if ((packedMeta & MZDR_CLUSTER_META_FULL_LEAF) !== 0) {
              fullLeafBits[c >>> 5]! |= 1 << (c & 31);
            }
          }
        }
        return {
          localPageCount: mesh.localPageCount,
          globalPageStart: mesh.globalPageStart,
          pageClusterCounts,
          fullLeafBits,
          fullLeafClustersByPage: undefined,
        };
      });

      const assetId = `mzn_${this._nextAssetSeq++}`;
      const defaultCoalesceBytes = clampCoalesceTarget(
        request.coalesceTargetBytes,
        manifest.streaming.pageBudgetBytes || DEFAULT_COALESCE_TARGET_BYTES
      );

      this._assets.set(assetId, {
        assetId,
        manifestUrl: request.manifestUrl,
        manifest,
        packUrls,
        packByteLengths,
        pageDirectory: parsed.pageDirectory,
        meshExtraction,
        rootInlinePages,
        cacheBinding,
        cacheModel,
        defaultCoalesceBytes,
      });

      if (deferredRootWrite !== undefined) {
        this._enqueueCacheWrite({ assetId, ...deferredRootWrite });
      }

      // Warm up nested decode workers asynchronously once the earliest root asset is ready to ship
      // to Scene Worker, so WASM compilation overlaps WebGPU pipeline setup and all detail page
      // batches from batch #1 onward decode in parallel across CPU cores.
      this._decodePool.warmup();

      return {
        action: 'openAsset',
        assetId,
        manifest,
        rootBuffer,
        rootPages,
        manifestBytes: manifestText.length,
        rootBytes: wireRootBytes,
        rootFromCache,
      };
    } finally {
      // Yield one unthrottled macrotask before releasing the next queued asset's CPU decode so the
      // MessagePort reply for the just-completed asset flushes immediately without background timer clamping.
      this._scheduleDecodeRelease(releaseDecode);
    }
  }

  private async _fetchPages(
    request: Extract<MznStreamRequest, { action: 'fetchPages' }>,
    signal: AbortSignal
  ): Promise<MznFetchPagesResult> {
    signal.throwIfAborted();
    const asset = this._assets.get(request.assetId);
    if (asset === undefined) {
      throw new Error(`Unknown or closed MZN assetId: ${request.assetId}`);
    }
    const coalesceTarget = clampCoalesceTarget(request.coalesceTargetBytes, asset.defaultCoalesceBytes);

    // Deduplicate requested global page IDs and validate directory bounds.
    const uniqueEntries: MznPageDirectoryEntry[] = [];
    const seen = new Set<number>();
    for (const gid of request.globalPageIds) {
      if (seen.has(gid)) {
        continue;
      }
      seen.add(gid);
      const entry = asset.pageDirectory[gid];
      if (entry === undefined || entry.packIndex === MZN_PACK_INLINE_ROOT) {
        continue;
      }
      if (entry.packIndex >= asset.packUrls.length) {
        throw new RangeError(`MZN page ${gid} packIndex ${entry.packIndex} out of bounds.`);
      }
      uniqueEntries.push(entry);
    }

    this._activeFetchCount++;
    try {
      const decodeGroupPromises: Promise<MznPrepackedPage[]>[] = [];
      const cacheHitInputs: MznDecodePageInput[] = [];
      const misses: MissPageItem[] = [];
      let cacheHitBytes = 0;
      let networkBytes = 0;
      let httpRequests = 0;
      let coalescedRequests = 0;

      // 1. RAM LRU + OPFS per-page cache-first check (strictly keyed by canonical logical page ID).
      const ramHitIndices = new Set<number>();
      await Promise.all(
        uniqueEntries.map(async (entry) => {
          const blockId = `p:${entry.globalPageId}`;
          const ramKey = `${asset.assetId}/${blockId}`;
          const ramHit = this._getRamPage(ramKey);
          if (ramHit !== undefined) {
            cacheHitBytes += ramHit.byteLength;
            ramHitIndices.add(cacheHitInputs.length);
            cacheHitInputs.push({
              wireBytes: ramHit,
              globalPageId: entry.globalPageId,
              meshIndex: entry.meshIndex,
              localPageIndex: entry.localPageIndex,
              fromCache: true,
              verifyCrc: false,
            });
            return;
          }

          let ticket: BlobCacheTicket | undefined;
          let ttlMs = 0;
          if (asset.cacheBinding !== undefined && asset.cacheModel !== undefined) {
            const opfsHit = await asset.cacheBinding.readCachedModelBlock(
              asset.cacheModel,
              blockId,
              entry.compressedBytes
            );
            signal.throwIfAborted();
            if (opfsHit.hit && opfsHit.bytes !== undefined) {
              const view = new Uint8Array(opfsHit.bytes);
              cacheHitBytes += view.byteLength;
              const ramCopy = new Uint8Array(new ArrayBuffer(view.byteLength));
              ramCopy.set(view);
              this._putRamPage(ramKey, ramCopy);
              cacheHitInputs.push({
                wireBytes: view,
                globalPageId: entry.globalPageId,
                meshIndex: entry.meshIndex,
                localPageIndex: entry.localPageIndex,
                fromCache: true,
                verifyCrc: false,
              });
              return;
            }
            ticket = opfsHit.ticket;
            ttlMs = opfsHit.ttlMs;
          }

          misses.push({ entry, blockId, ramKey, ticket, ttlMs });
        })
      );
      signal.throwIfAborted();

      // Dispatch cache-hit decodes across the decode worker pool immediately while misses fetch over HTTP.
      // Check worker readiness synchronously right before dispatch so RAM LRU buffers can never be detached.
      if (cacheHitInputs.length > 0) {
        if (this._decodePool.hasReadyWorkers && ramHitIndices.size > 0) {
          for (const idx of ramHitIndices) {
            const item = cacheHitInputs[idx]!;
            const copy = new Uint8Array(new ArrayBuffer(item.wireBytes.byteLength));
            copy.set(item.wireBytes);
            cacheHitInputs[idx] = { ...item, wireBytes: copy };
          }
        }
        decodeGroupPromises.push(this._decodePool.decodeBatch(cacheHitInputs, signal));
      }

      const failedPages: MznFailedPage[] = [];
      let firstSpanError: unknown;
      let hasSpanError = false;

      // 2. Coalesce ONLY cache misses within the same pack (gap <= 16 KiB, span <= coalesceTarget).
      if (misses.length > 0) {
        misses.sort((a, b) =>
          a.entry.packIndex !== b.entry.packIndex
            ? a.entry.packIndex - b.entry.packIndex
            : a.entry.byteOffset - b.entry.byteOffset
        );

        const spans: CoalescedSpan[] = [];
        for (const item of misses) {
          const e = item.entry;
          const pStart = e.byteOffset;
          const pEnd = e.byteOffset + e.compressedBytes - 1;
          const packLen = asset.packByteLengths[e.packIndex] ?? 0;
          const isWholeFile =
            asset.manifest.streaming.packMode === 'discrete' ||
            (pStart === 0 && e.compressedBytes === packLen);

          const prev = spans.length > 0 ? spans[spans.length - 1] : undefined;
          if (
            prev !== undefined &&
            !isWholeFile &&
            !prev.isWholeFile &&
            prev.packIndex === e.packIndex &&
            pStart >= prev.endByte + 1 &&
            pStart - (prev.endByte + 1) <= COALESCE_MAX_GAP_BYTES &&
            pEnd - prev.startByte + 1 <= coalesceTarget
          ) {
            (prev as { endByte: number }).endByte = pEnd;
            prev.items.push(item);
          } else {
            spans.push({
              packIndex: e.packIndex,
              startByte: pStart,
              endByte: pEnd,
              isWholeFile,
              items: [item],
            });
          }
        }

        // 3. Execute HTTP fetches (strict 206 guard) and pipeline each arriving span straight into the decode pool.
        // Isolate per-span errors so one missing/404 pack never discards sibling healthy pages in the same batch.
        const spanResults = await Promise.allSettled(
          spans.map(async (span): Promise<MznPrepackedPage[]> => {
            signal.throwIfAborted();
            const url = asset.packUrls[span.packIndex]!;
            const packLen = asset.packByteLengths[span.packIndex] ?? 0;
            httpRequests++;
            if (span.items.length > 1) {
              coalescedRequests++;
            }

            const spanBytes = await this._fetchSpanBytes(
              url,
              packLen,
              span.startByte,
              span.endByte,
              span.isWholeFile,
              signal
            );
            signal.throwIfAborted();
            networkBytes += spanBytes.byteLength;

            // 4. Split back into individual logical pages, store in RAM LRU + deferred OPFS queue, and decode.
            // Reuse spanBytes directly for single-page spans and skip decodeCopy when decoding inline (read-only).
            const willTransferSpan = this._decodePool.hasReadyWorkers;
            const spanDecodeInputs: MznDecodePageInput[] = new Array(span.items.length);
            for (let i = 0; i < span.items.length; i++) {
              const item = span.items[i]!;
              const relStart = item.entry.byteOffset - span.startByte;
              const len = item.entry.compressedBytes;
              let cacheCopy: Uint8Array<ArrayBuffer>;
              if (
                span.items.length === 1 &&
                relStart === 0 &&
                len === spanBytes.byteLength &&
                spanBytes.byteOffset === 0 &&
                spanBytes.buffer.byteLength === len
              ) {
                cacheCopy = spanBytes;
              } else {
                cacheCopy = new Uint8Array(new ArrayBuffer(len));
                cacheCopy.set(spanBytes.subarray(relStart, relStart + len));
              }

              let wireBytes: Uint8Array<ArrayBuffer>;
              if (willTransferSpan) {
                wireBytes = new Uint8Array(new ArrayBuffer(len));
                wireBytes.set(cacheCopy);
              } else {
                wireBytes = cacheCopy;
              }

              this._putRamPage(item.ramKey, cacheCopy);
              if (
                asset.cacheBinding !== undefined &&
                asset.cacheModel !== undefined &&
                item.ticket !== undefined &&
                item.ttlMs > 0
              ) {
                this._enqueueCacheWrite({
                  assetId: asset.assetId,
                  binding: asset.cacheBinding,
                  model: asset.cacheModel,
                  blockId: item.blockId,
                  bytes: cacheCopy,
                  ticket: item.ticket,
                  ttlMs: item.ttlMs,
                });
              }

              spanDecodeInputs[i] = {
                wireBytes,
                globalPageId: item.entry.globalPageId,
                meshIndex: item.entry.meshIndex,
                localPageIndex: item.entry.localPageIndex,
                fromCache: false,
                verifyCrc: false,
              };
            }
            return this._decodePool.decodeBatch(spanDecodeInputs, signal);
          })
        );
        signal.throwIfAborted();

        for (let i = 0; i < spanResults.length; i++) {
          const outcome = spanResults[i]!;
          if (outcome.status === 'fulfilled') {
            decodeGroupPromises.push(Promise.resolve(outcome.value));
          } else {
            if (isAbortError(outcome.reason)) {
              throw outcome.reason;
            }
            if (!hasSpanError) {
              hasSpanError = true;
              firstSpanError = outcome.reason;
            }
            const permanent = isPermanentHttpFailure(outcome.reason);
            for (const item of spans[i]!.items) {
              failedPages.push({ globalPageId: item.entry.globalPageId, permanent });
            }
          }
        }
      }

      const decodedGroups = await Promise.all(decodeGroupPromises);
      const pages: MznPrepackedPage[] = [];
      for (const grp of decodedGroups) {
        for (let i = 0; i < grp.length; i++) {
          pages.push(grp[i]!);
        }
      }
      if (pages.length === 0 && hasSpanError) {
        throw firstSpanError;
      }
      return {
        action: 'fetchPages',
        assetId: asset.assetId,
        pages,
        ...(failedPages.length > 0 ? { failedPages } : {}),
        networkBytes,
        cacheHitBytes,
        httpRequests,
        coalescedRequests,
      };
    } finally {
      this._activeFetchCount = Math.max(0, this._activeFetchCount - 1);
      if (this._activeFetchCount === 0 && this._pendingCacheWrites.length > 0) {
        this._scheduleCacheWriteFlush(CACHE_WRITE_IDLE_MS);
      }
    }
  }

  private _closeAsset(assetId: string): MznCloseAssetResult {
    this._flushCacheWritesForAsset(assetId);
    const existed = this._assets.delete(assetId);
    const prefix = `${assetId}/`;
    for (const key of [...this._ramLru.keys()]) {
      if (key.startsWith(prefix)) {
        const entry = this._ramLru.get(key)!;
        this._ramLru.delete(key);
        this._ramLruBytes -= entry.bytes.byteLength;
      }
    }
    return { action: 'closeAsset', assetId, closed: existed };
  }
}
