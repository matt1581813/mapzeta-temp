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
import {
  MZN_PACK_INLINE_ROOT,
  MZDR_CLUSTER_META_FULL_LEAF,
  MZRT_FLAG_BODY_ZSTD,
  MZRT_HEADER_BYTES,
  MZRT_MAGIC,
  MZRT_MAX_BYTES,
  MZRT_VERSION,
  parseMznRootBin,
  readMznManifest,
  type MznManifest,
  type MznPageDirectoryEntry,
  type MznPrepackedPage,
  type ParsedMznRoot,
} from '../../../../shared/nanite/MznFormat.js';
import type {
  MznCloseAssetResult,
  MznFetchPagesResult,
  MznOpenAssetResult,
  MznStreamRequest,
  MznStreamResult,
} from '../../../../shared/nanite/MznProtocol.js';
import { decodeBoundedZstd } from '../../../codecs/zstd/boundedZstd.js';
import { decodeAndPrepackMzpgPage } from './decodeMzpg.js';

const MAX_RAM_LRU_BYTES = 24 * 1024 * 1024;
const COALESCE_MAX_GAP_BYTES = 16 * 1024;
const COALESCE_HARD_CAP_BYTES = 384 * 1024;
const MAX_FULL_FALLBACK_200_BYTES = 512 * 1024;
const DEFAULT_COALESCE_TARGET_BYTES = 256 * 1024;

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

/** Expand a Zstd-framed `MZRT` root body (`MZRT_FLAG_BODY_ZSTD`) into its canonical uncompressed layout. */
export async function expandMzrtRootBuffer(
  wireBuffer: ArrayBuffer,
  signal: AbortSignal
): Promise<ArrayBuffer> {
  if (wireBuffer.byteLength < MZRT_HEADER_BYTES) {
    throw new RangeError(`Invalid MZRT wire buffer size: ${wireBuffer.byteLength}.`);
  }
  const hdr = new Uint32Array(wireBuffer, 0, 16);
  if (hdr[0] !== MZRT_MAGIC || hdr[1] !== MZRT_VERSION) {
    throw new RangeError('Invalid MZRT header magic or version.');
  }
  const flags = hdr[3]!;
  if ((flags & MZRT_FLAG_BODY_ZSTD) === 0) {
    return wireBuffer;
  }
  const uncompressedTotal = hdr[2]!;
  if (
    uncompressedTotal < MZRT_HEADER_BYTES ||
    uncompressedTotal > MZRT_MAX_BYTES ||
    uncompressedTotal % 16 !== 0
  ) {
    throw new RangeError(`Invalid compressed MZRT uncompressed totalBytes: ${uncompressedTotal}.`);
  }
  if (wireBuffer.byteLength < MZRT_HEADER_BYTES + 4) {
    throw new RangeError('Truncated compressed MZRT body length prefix.');
  }
  const compressedLen = new DataView(wireBuffer, MZRT_HEADER_BYTES, 4).getUint32(0, true);
  if (MZRT_HEADER_BYTES + 4 + compressedLen > wireBuffer.byteLength) {
    throw new RangeError(
      `Compressed MZRT frame (${compressedLen} B) exceeds wire buffer (${wireBuffer.byteLength} B).`
    );
  }
  const expectedBodyLen = uncompressedTotal - MZRT_HEADER_BYTES;
  const decompressedBody = await decodeBoundedZstd(
    new Uint8Array(wireBuffer, MZRT_HEADER_BYTES + 4, compressedLen),
    {
      expectedByteLength: expectedBodyLen,
      maxByteLength: MZRT_MAX_BYTES,
      signal,
    }
  );
  signal.throwIfAborted();
  const out = new ArrayBuffer(uncompressedTotal);
  const outBytes = new Uint8Array(out);
  outBytes.set(new Uint8Array(wireBuffer, 0, MZRT_HEADER_BYTES), 0);
  outBytes.set(decompressedBody, MZRT_HEADER_BYTES);
  const outHdr = new Uint32Array(out, 0, 16);
  outHdr[3] = (flags & ~MZRT_FLAG_BODY_ZSTD) >>> 0;
  return out;
}

export class MznAssetStore {
  private readonly _assets = new Map<string, OpenedMznAsset>();
  private readonly _ramLru = new Map<string, RamPageEntry>();
  private _ramLruBytes = 0;
  private _nextAssetSeq = 1;
  private _openDecodeTail: Promise<void> = Promise.resolve();

  clear(): void {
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
      const resp = await fetch(url, { signal });
      if (!resp.ok) {
        throw new Error(`MZN discrete pack fetch failed (${resp.status}): ${url}`);
      }
      const ab = await resp.arrayBuffer();
      if (ab.byteLength !== expectedSpanBytes) {
        throw new RangeError(
          `MZN discrete pack size mismatch (${ab.byteLength} !== ${expectedSpanBytes}): ${url}`
        );
      }
      return new Uint8Array(ab);
    }
    const rangeHeader = `bytes=${startByte}-${endByte}`;
    const resp = await fetch(url, { headers: { Range: rangeHeader }, signal });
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
    throw new Error(`MZN Range fetch failed (${resp.status}): ${url}`);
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
    const manifestResp = await fetch(request.manifestUrl, { signal });
    if (!manifestResp.ok) {
      throw new Error(`Failed to fetch MZN manifest (${manifestResp.status}): ${request.manifestUrl}`);
    }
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

    if (rootBuffer === undefined) {
      const rootResp = await fetch(rootUrl, { signal });
      if (!rootResp.ok) {
        throw new Error(`Failed to fetch MZN root.bin (${rootResp.status}): ${rootUrl}`);
      }
      rootBuffer = await rootResp.arrayBuffer();
      signal.throwIfAborted();
      if (
        cacheBinding !== undefined &&
        cacheModel !== undefined &&
        rootTicket !== undefined &&
        rootTtlMs > 0
      ) {
        cacheBinding.storeCachedModelBlock(
          cacheModel,
          'root.bin',
          new Uint8Array(rootBuffer.slice(0)),
          rootTicket,
          rootTtlMs,
          signal
        );
      }
    }

    // Serialize ONLY the synchronous CPU decode/pre-pack section per asset (after parallel network/OPFS I/O)
    // so the earliest arriving section posts its ready root immediately to Scene Worker (overlapping GlassOit
    // compilation and pipelined GPU mounting with subsequent sections' Zstd decode).
    const prevDecode = this._openDecodeTail;
    let releaseDecode!: () => void;
    this._openDecodeTail = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });
    await prevDecode;
    try {
      signal.throwIfAborted();
      const wireRootBytes = rootBuffer.byteLength;
      rootBuffer = await expandMzrtRootBuffer(rootBuffer, signal);
      const parsed: ParsedMznRoot = parseMznRootBin(rootBuffer, !rootFromCache);

      // Decode and pre-pack every mesh's always-resident Page 0 right inside Resource Worker!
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
          const copy = new Uint8Array(new ArrayBuffer(entry.compressedBytes));
          copy.set(pageSlice);
          rootInlinePages.set(entry.globalPageId, copy);
        }
        rootPages[i] = await decodeAndPrepackMzpgPage(
          pageSlice,
          {
            globalPageId: entry.globalPageId,
            meshIndex: entry.meshIndex,
            localPageIndex: 0,
            fromCache: rootFromCache,
          },
          signal
        );
      }
      signal.throwIfAborted();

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
      // Yield one macrotask before releasing the next queued asset's CPU decode so the MessagePort reply
      // for the just-completed asset flushes to Scene Worker immediately without event-loop starvation.
      setTimeout(releaseDecode, 0);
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

    const decodedTasks: Promise<MznPrepackedPage>[] = [];
    const misses: MissPageItem[] = [];
    let cacheHitBytes = 0;
    let networkBytes = 0;
    let httpRequests = 0;
    let coalescedRequests = 0;

    // 1. RAM LRU + OPFS per-page cache-first check (strictly keyed by canonical logical page ID).
    await Promise.all(
      uniqueEntries.map(async (entry) => {
        const blockId = `p:${entry.globalPageId}`;
        const ramKey = `${asset.assetId}/${blockId}`;
        const ramHit = this._getRamPage(ramKey);
        if (ramHit !== undefined) {
          cacheHitBytes += ramHit.byteLength;
          decodedTasks.push(
            decodeAndPrepackMzpgPage(
              ramHit,
              {
                globalPageId: entry.globalPageId,
                meshIndex: entry.meshIndex,
                localPageIndex: entry.localPageIndex,
                fromCache: true,
              },
              signal
            )
          );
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
            this._putRamPage(ramKey, view);
            decodedTasks.push(
              decodeAndPrepackMzpgPage(
                view,
                {
                  globalPageId: entry.globalPageId,
                  meshIndex: entry.meshIndex,
                  localPageIndex: entry.localPageIndex,
                  fromCache: true,
                },
                signal
              )
            );
            return;
          }
          ticket = opfsHit.ticket;
          ttlMs = opfsHit.ttlMs;
        }

        misses.push({ entry, blockId, ramKey, ticket, ttlMs });
      })
    );
    signal.throwIfAborted();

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
          asset.manifest.streaming.packMode === 'discrete' || (pStart === 0 && e.compressedBytes === packLen);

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

      // 3. Execute HTTP fetches (strict 206 guard for Range spans).
      await Promise.all(
        spans.map(async (span) => {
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

          // 4. Split back into individual logical pages, cache per-page, and pre-pack for GPU.
          for (const item of span.items) {
            const relStart = item.entry.byteOffset - span.startByte;
            const len = item.entry.compressedBytes;
            const ownedCopy = new Uint8Array(new ArrayBuffer(len));
            ownedCopy.set(spanBytes.subarray(relStart, relStart + len));

            this._putRamPage(item.ramKey, ownedCopy);
            if (
              asset.cacheBinding !== undefined &&
              asset.cacheModel !== undefined &&
              item.ticket !== undefined &&
              item.ttlMs > 0
            ) {
              asset.cacheBinding.storeCachedModelBlock(
                asset.cacheModel,
                item.blockId,
                ownedCopy,
                item.ticket,
                item.ttlMs,
                signal
              );
            }

            decodedTasks.push(
              decodeAndPrepackMzpgPage(
                ownedCopy,
                {
                  globalPageId: item.entry.globalPageId,
                  meshIndex: item.entry.meshIndex,
                  localPageIndex: item.entry.localPageIndex,
                  fromCache: false,
                },
                signal
              )
            );
          }
        })
      );
    }

    const pages = await Promise.all(decodedTasks);
    return {
      action: 'fetchPages',
      assetId: asset.assetId,
      pages,
      networkBytes,
      cacheHitBytes,
      httpRequests,
      coalescedRequests,
    };
  }

  private _closeAsset(assetId: string): MznCloseAssetResult {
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
