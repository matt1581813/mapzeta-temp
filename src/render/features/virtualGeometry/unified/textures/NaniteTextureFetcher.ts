import type { CacheBinding } from '../../../../resources/CacheByteClient.js';
import {
  fetchCachedRangeBytes,
  fetchCachedResourceHandle,
  type CachedResourceHandle,
} from '../../../../resources/fetchCachedBytes.js';
import type { ResourceClient } from '../../../../resources/ResourceClient.js';
import type { NaniteDownloadItemKind } from '../../../../../shared/nanite/NanitePbrMaterial.js';
import {
  NTC_INITIAL_HEADER_PROBE_BYTES,
  getNtcHeaderAndWeightsEndByte,
  parseNtcHeaderAndWeights,
  unpackNtcLatentRange,
  type NtcLatentMipData,
  type ParsedNtcHeader,
} from '../../../../../shared/textures/ntcReader.js';
import type { NaniteDownloadMonitor } from './NaniteDownloadMonitor.js';

/**
 * Unified transfer monitor, OPFS-cached whole-file / Range fetcher, and progressive NTC header+tail reader
 * for `NaniteTextureBank`.
 */
export class NaniteTextureFetcher {
  downloadedBytes = 0;
  cachedHits = 0;
  networkFetches = 0;

  constructor(
    private readonly _resources: ResourceClient,
    private readonly _downloadMonitor: NaniteDownloadMonitor,
    private readonly _resolveMaxMaterialDim: (hintName?: string) => number
  ) {}

  resetCounters(): void {
    this._downloadMonitor.reset();
    this.downloadedBytes = 0;
    this.cachedHits = 0;
    this.networkFetches = 0;
  }

  describeTextureTransfer(
    url: string,
    rangeBytes?: number,
    explicitDim?: number
  ): { readonly label: string; readonly kind: NaniteDownloadItemKind } {
    const clean = url.split('?')[0] ?? url;
    const parts = clean.split('/');
    const file = parts[parts.length - 1] ?? clean;
    const parent = parts[parts.length - 2] ?? '';

    const ntcMatch = /^([a-z0-9_]+)\.ntc$/i.exec(file);
    if (ntcMatch) {
      const mat = ntcMatch[1]!;
      const partLabel =
        rangeBytes === undefined
          ? '完整包'
          : rangeBytes <= 65536
            ? '头+MLP权重'
            : rangeBytes >= 3 * 1048576
              ? '高分Latent'
              : '粗尾链';
      return { label: `NTC Range · ${mat} ${partLabel}`, kind: 'ntc-range' };
    }

    const ddsTailMatch = /^rdo_([a-z0-9_]+)_(diff|arm|nor)_tail(\d+)\.dds$/i.exec(file);
    if (ddsTailMatch) {
      return {
        label: `BC 尾链${ddsTailMatch[3]} · ${ddsTailMatch[1]} ${ddsTailMatch[2]}`,
        kind: 'tail',
      };
    }

    const ddsMipMatch = /^rdo_([a-z0-9_]+)_(diff|arm|nor)_m(\d+)\.dds$/i.exec(file);
    if (ddsMipMatch) {
      const baseTopDim = this._resolveMaxMaterialDim(ddsMipMatch[1]);
      const dim =
        explicitDim !== undefined && explicitDim > 0
          ? explicitDim
          : Math.max(4, baseTopDim >> Number(ddsMipMatch[3]));
      const dimTag = dim >= 1024 ? `${dim / 1024}K` : `${dim}px`;
      const fmt = ddsMipMatch[2] === 'nor' ? 'BC5' : 'BC7';
      return {
        label: `${fmt} ${dimTag} · ${ddsMipMatch[1]} ${ddsMipMatch[2]}`,
        kind: dim <= 512 ? 'tail' : 'mip-bc',
      };
    }

    const webpMipMatch = /^mip(\d+)\.(webp|png|jpg)$/i.exec(file);
    if (webpMipMatch) {
      const baseTopDim = this._resolveMaxMaterialDim(parent);
      const dim =
        explicitDim !== undefined && explicitDim > 0
          ? explicitDim
          : Math.max(4, baseTopDim >> Number(webpMipMatch[1]));
      const dimTag = dim >= 1024 ? `${dim / 1024}K` : `${dim}px`;
      return {
        label: `WebP ${dimTag} · ${parent}`,
        kind: dim <= 512 ? 'tail' : 'mip-image',
      };
    }

    return { label: file, kind: 'mip-image' };
  }

  async fetchRaw(
    url: string,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal,
    priority: number,
    expectedBytes = 0,
    explicitDim?: number
  ): Promise<CachedResourceHandle> {
    const desc = this.describeTextureTransfer(url, undefined, explicitDim);
    const dlId = this._downloadMonitor.begin(desc.label, desc.kind, expectedBytes);
    const onProgress = (loadedBytes: number, totalBytes: number): void => {
      this._downloadMonitor.progress(dlId, loadedBytes, totalBytes);
    };

    const handle = await fetchCachedResourceHandle({
      resources: this._resources,
      cacheBinding,
      url,
      signal,
      priority,
      onProgress,
      onSettled: ({ bytes, fromCache, ok }) => {
        if (ok) {
          this.downloadedBytes += bytes;
        }
        this._downloadMonitor.finish(dlId, bytes, fromCache, ok);
      },
    });
    if (handle.fromCache) {
      this.cachedHits++;
    } else {
      this.networkFetches++;
    }
    return handle;
  }

  async fetchBytes(
    url: string,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal,
    priority: number,
    expectedBytes = 0,
    explicitDim?: number
  ): Promise<ArrayBuffer> {
    const raw = await this.fetchRaw(url, cacheBinding, signal, priority, expectedBytes, explicitDim);
    try {
      return await raw.toArrayBuffer();
    } finally {
      raw.release();
    }
  }

  async fetchRangeBytes(
    url: string,
    startByte: number,
    endByteExclusive: number,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal,
    priority: number
  ): Promise<ArrayBuffer> {
    const expectedLen = endByteExclusive - startByte;
    const desc = this.describeTextureTransfer(url, expectedLen);
    const dlId = this._downloadMonitor.begin(desc.label, desc.kind, expectedLen);
    const onProgress = (loadedBytes: number, totalBytes: number): void => {
      this._downloadMonitor.progress(dlId, loadedBytes, totalBytes);
    };

    const { buffer, fromCache } = await fetchCachedRangeBytes({
      resources: this._resources,
      cacheBinding,
      url,
      startByte,
      endByteExclusive,
      signal,
      priority,
      onProgress,
      onSettled: ({ bytes, fromCache: hit, ok }) => {
        if (ok) {
          this.downloadedBytes += bytes;
        }
        this._downloadMonitor.finish(dlId, bytes, hit, ok);
      },
    });
    if (fromCache) {
      this.cachedHits++;
    } else {
      this.networkFetches++;
    }
    return buffer;
  }

  async fetchNtcHeaderAndTail(
    url: string,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal,
    maxTailDim?: number
  ): Promise<{
    readonly header: ParsedNtcHeader;
    readonly coarseMips: readonly NtcLatentMipData[];
    readonly firstLatentMip: number;
  }> {
    let prefixBuf = await this.fetchRangeBytes(
      url,
      0,
      NTC_INITIAL_HEADER_PROBE_BYTES,
      cacheBinding,
      signal,
      10
    );
    const neededEnd = getNtcHeaderAndWeightsEndByte(prefixBuf);
    if (neededEnd > prefixBuf.byteLength) {
      prefixBuf = await this.fetchRangeBytes(url, 0, neededEnd, cacheBinding, signal, 10);
    }
    const header = parseNtcHeaderAndWeights(prefixBuf);
    let firstLatentMip = header.coarseStartLatentMip;
    let tailRange = header.coarseTailRange;
    if (maxTailDim !== undefined) {
      const targetColorIdx = header.colorMips.findIndex((cm) => cm.width <= maxTailDim);
      if (targetColorIdx >= 0) {
        const targetLatent = header.colorMips[targetColorIdx]!.latentMip;
        if (targetLatent > firstLatentMip && targetLatent < header.latentMipLayouts.length) {
          firstLatentMip = targetLatent;
          let startByte = Number.POSITIVE_INFINITY;
          let endByteExclusive = 0;
          for (let m = firstLatentMip; m < header.latentMipLayouts.length; m++) {
            for (const r of header.latentMipLayouts[m]!.layerRanges) {
              if (r.startByte < startByte) {
                startByte = r.startByte;
              }
              if (r.endByteExclusive > endByteExclusive) {
                endByteExclusive = r.endByteExclusive;
              }
            }
          }
          tailRange = { startByte, endByteExclusive };
        }
      }
    }
    const tailBuf = await this.fetchRangeBytes(
      url,
      tailRange.startByte,
      tailRange.endByteExclusive,
      cacheBinding,
      signal,
      10
    );
    const coarseMips = unpackNtcLatentRange(
      header,
      tailBuf,
      tailRange.startByte,
      firstLatentMip,
      header.latentMipLayouts.length - 1
    );
    return { header, coarseMips, firstLatentMip };
  }
}
