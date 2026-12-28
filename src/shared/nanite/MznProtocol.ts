/**
 * Direct `MessagePort` IPC protocol between Scene Worker (`ResourceClient`) and Resource Worker
 * (`ResourceWorkerRuntime` / `MznAssetStore`) for unified `MZN v1` streaming.
 */

import type { MznManifest, MznPrepackedPage } from './MznFormat.js';

export type MznStreamRequest =
  | {
      readonly action: 'openAsset';
      readonly manifestUrl: string;
      readonly cacheSourceId?: string | undefined;
      readonly coalesceTargetBytes?: number | undefined;
    }
  | {
      readonly action: 'fetchPages';
      readonly assetId: string;
      readonly globalPageIds: readonly number[];
      readonly coalesceTargetBytes?: number | undefined;
    }
  | {
      readonly action: 'closeAsset';
      readonly assetId: string;
    };

export interface MznOpenAssetResult {
  readonly action: 'openAsset';
  readonly assetId: string;
  readonly manifest: MznManifest;
  readonly rootBuffer: ArrayBuffer;
  readonly rootPages: readonly MznPrepackedPage[];
  readonly manifestBytes: number;
  readonly rootBytes: number;
  readonly rootFromCache: boolean;
}

export interface MznFailedPage {
  readonly globalPageId: number;
  readonly permanent: boolean;
}

export interface MznFetchPagesResult {
  readonly action: 'fetchPages';
  readonly assetId: string;
  readonly pages: readonly MznPrepackedPage[];
  readonly failedPages?: readonly MznFailedPage[] | undefined;
  readonly networkBytes: number;
  readonly cacheHitBytes: number;
  readonly httpRequests: number;
  readonly coalescedRequests: number;
}

export interface MznCloseAssetResult {
  readonly action: 'closeAsset';
  readonly assetId: string;
  readonly closed: boolean;
}

export type MznStreamResult = MznOpenAssetResult | MznFetchPagesResult | MznCloseAssetResult;

/** Validate an incoming `MznStreamRequest` at the worker IPC boundary. */
export function readMznStreamRequest(value: unknown): MznStreamRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Invalid MZN stream request.');
  }
  const obj = value as Record<string, unknown>;
  if (obj.action === 'openAsset') {
    if (typeof obj.manifestUrl !== 'string' || obj.manifestUrl.length === 0) {
      throw new TypeError('Invalid MZN openAsset manifestUrl.');
    }
    const cacheSourceId =
      typeof obj.cacheSourceId === 'string' && obj.cacheSourceId.length > 0 ? obj.cacheSourceId : undefined;
    const coalesceTargetBytes =
      typeof obj.coalesceTargetBytes === 'number' && Number.isFinite(obj.coalesceTargetBytes)
        ? obj.coalesceTargetBytes
        : undefined;
    return { action: 'openAsset', manifestUrl: obj.manifestUrl, cacheSourceId, coalesceTargetBytes };
  }
  if (obj.action === 'fetchPages') {
    if (typeof obj.assetId !== 'string' || obj.assetId.length === 0) {
      throw new TypeError('Invalid MZN fetchPages assetId.');
    }
    if (
      !Array.isArray(obj.globalPageIds) ||
      obj.globalPageIds.length === 0 ||
      obj.globalPageIds.length > 128
    ) {
      throw new RangeError('Invalid MZN fetchPages globalPageIds list.');
    }
    const ids: number[] = [];
    for (const id of obj.globalPageIds) {
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 0) {
        throw new TypeError('Invalid MZN globalPageId.');
      }
      ids.push(id);
    }
    const coalesceTargetBytes =
      typeof obj.coalesceTargetBytes === 'number' && Number.isFinite(obj.coalesceTargetBytes)
        ? obj.coalesceTargetBytes
        : undefined;
    return { action: 'fetchPages', assetId: obj.assetId, globalPageIds: ids, coalesceTargetBytes };
  }
  if (obj.action === 'closeAsset') {
    if (typeof obj.assetId !== 'string' || obj.assetId.length === 0) {
      throw new TypeError('Invalid MZN closeAsset assetId.');
    }
    return { action: 'closeAsset', assetId: obj.assetId };
  }
  throw new TypeError(`Unsupported MZN stream action: ${String(obj.action)}.`);
}

/** Light structural validation of a reply returned from Resource Worker. */
export function readMznStreamResult(value: unknown): MznStreamResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Invalid MZN stream result.');
  }
  const obj = value as Record<string, unknown>;
  if (obj.action === 'openAsset' || obj.action === 'fetchPages' || obj.action === 'closeAsset') {
    return value as MznStreamResult;
  }
  throw new TypeError(`Unsupported MZN stream result action: ${String(obj.action)}.`);
}

function _pushPrepackedTransferables(
  page: MznPrepackedPage,
  seen: Set<ArrayBuffer>,
  out: Transferable[]
): void {
  const buffers = [
    page.chunkWords.buffer,
    page.chunkUsedWords.buffer,
    page.clusterChunkIndex.buffer,
    page.clusterWordOffset.buffer,
    page.clusterVertexCount.buffer,
    page.clusterTriangleCount.buffer,
    page.clusterLodLevel.buffer,
    page.clusterBounds.buffer,
  ];
  for (const buf of buffers) {
    if (!seen.has(buf)) {
      seen.add(buf);
      out.push(buf);
    }
  }
}

/** Collect all unique owned `ArrayBuffer`s in an `MznStreamResult` for zero-copy `postMessage` transfer. */
export function collectMznStreamTransferables(result: MznStreamResult): Transferable[] {
  const out: Transferable[] = [];
  const seen = new Set<ArrayBuffer>();
  if (result.action === 'openAsset') {
    seen.add(result.rootBuffer);
    out.push(result.rootBuffer);
    for (const page of result.rootPages) {
      _pushPrepackedTransferables(page, seen, out);
    }
  } else if (result.action === 'fetchPages') {
    for (const page of result.pages) {
      _pushPrepackedTransferables(page, seen, out);
    }
  }
  return out;
}
