/**
 * Resource Worker single-feature triangle extractor for unified `MZN v1` + `MZFT v3` BIM assets.
 *
 * Because every `MZN v1` page (`MZPG`) is 100% self-contained (zero cross-page dependencies,
 * no UE strip decoder, no `rawGlass` non-Nanite bypass), extraction simply:
 *   1. Looks up `FULL_LEAF` clusters per local page from `MznAssetStore` (zero extra network).
 *   2. Queries `MzftReader.readPages` + `findMatchingClustersInMzftPage` for matching clusters.
 *   3. Fetches only the needed `MZPG` page(s) via `MznAssetStore` (RAM LRU / OPFS cache-first).
 *   4. Decodes local positions & triangles via `decodeMzpgToRawClusters` and filters by feature.
 */

import type { FractureMznFeatureRequest } from '../../../shared/nanite/NativeStream.js';
import type { MzftReader } from '../../loaders/nanite/MzftReader.js';
import type { MznAssetStore } from '../../loaders/nanite/mzn/MznAssetStore.js';
import { decodeMzpgToRawClusters } from '../../loaders/nanite/mzn/decodeMzpg.js';
import {
  findMatchingClustersInMzftPage,
  matchesClusterFeatureFilter,
  type ClusterFeatureFilter,
} from './mzftClusterFilter.js';

export interface ExtractedMznFeatureMesh {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly extractMs: number;
}

export class MznFeatureExtractor {
  async extract(
    request: FractureMznFeatureRequest,
    mznStore: MznAssetStore,
    mzft: MzftReader,
    signal: AbortSignal
  ): Promise<ExtractedMznFeatureMesh> {
    const t0 = performance.now();
    signal.throwIfAborted();

    const meshInfo = await mznStore.getMeshExtractionInfo(
      request.assetId,
      request.manifestUrl,
      request.geometry,
      signal
    );
    const { localPageCount, globalPageStart, fullLeafClustersByPage } = meshInfo;

    // Fallback to Page 0 all clusters if a single-page mesh did not mark FULL_LEAF bits.
    const leafMap = new Map<number, ReadonlySet<number>>(fullLeafClustersByPage);
    if (leafMap.size === 0 && localPageCount > 0) {
      const p0Clusters = new Set<number>();
      for (let c = 0; c < meshInfo.pageClusterCounts[0]!; c++) {
        p0Clusters.add(c);
      }
      leafMap.set(0, p0Clusters);
    }

    const targetsByPageCluster = new Map<string, ClusterFeatureFilter | null>();
    const neededLocalPages = new Set<number>();

    if (request.feature !== undefined) {
      const pageList = [...leafMap.keys()];
      if (pageList.length > 0) {
        const decodedMzft = await mzft.readPages(
          {
            action: 'readFeaturePages',
            ...request.feature,
            pages: pageList.map((page) => ({
              geometry: request.geometry,
              page,
              set: request.set,
            })),
          },
          signal
        );
        for (const dp of decodedMzft) {
          const allowed = leafMap.get(dp.page);
          if (allowed === undefined) {
            continue;
          }
          const matched = findMatchingClustersInMzftPage(dp, request.localId, allowed);
          for (const [cid, filter] of matched) {
            targetsByPageCluster.set(`${dp.page}:${cid}`, filter);
            neededLocalPages.add(dp.page);
          }
        }
      }

      // Fallback 1: feature picked on a coarser non-leaf page.
      if (
        neededLocalPages.size === 0 &&
        request.hintPage !== undefined &&
        request.hintPage < localPageCount
      ) {
        const [dp] = await mzft.readPages(
          {
            action: 'readFeaturePages',
            ...request.feature,
            pages: [{ geometry: request.geometry, page: request.hintPage, set: request.set }],
          },
          signal
        );
        if (dp !== undefined) {
          const matched = findMatchingClustersInMzftPage(dp, request.localId);
          for (const [cid, filter] of matched) {
            targetsByPageCluster.set(`${dp.page}:${cid}`, filter);
            neededLocalPages.add(dp.page);
          }
        }
      }

      // Fallback 2: scan remaining pages and pick finest labeled tier without cross-LOD duplication.
      if (neededLocalPages.size === 0) {
        const remaining: number[] = [];
        for (let lp = 0; lp < localPageCount; lp++) {
          if (!leafMap.has(lp) && lp !== request.hintPage) {
            remaining.push(lp);
          }
        }
        if (remaining.length > 0) {
          const decodedRem = await mzft.readPages(
            {
              action: 'readFeaturePages',
              ...request.feature,
              pages: remaining.map((page) => ({
                geometry: request.geometry,
                page,
                set: request.set,
              })),
            },
            signal
          );
          let bestDetailPage = -1;
          const detailMatches = new Map<number, Map<number, ClusterFeatureFilter>>();
          let rootMatches: Map<number, ClusterFeatureFilter> | undefined;
          for (const dp of decodedRem) {
            const matched = findMatchingClustersInMzftPage(dp, request.localId);
            if (matched.size === 0) {
              continue;
            }
            if (dp.page === 0) {
              rootMatches = matched;
            } else {
              detailMatches.set(dp.page, matched);
              if (dp.page > bestDetailPage) {
                bestDetailPage = dp.page;
              }
            }
          }
          if (bestDetailPage > 0) {
            const picked = detailMatches.get(bestDetailPage)!;
            for (const [cid, filter] of picked) {
              targetsByPageCluster.set(`${bestDetailPage}:${cid}`, filter);
              neededLocalPages.add(bestDetailPage);
            }
          } else if (rootMatches !== undefined) {
            for (const [cid, filter] of rootMatches) {
              targetsByPageCluster.set(`0:${cid}`, filter);
              neededLocalPages.add(0);
            }
          }
        }
      }
    } else {
      // Unlabeled mesh: extract all FULL_LEAF clusters.
      for (const [lp, cSet] of leafMap) {
        neededLocalPages.add(lp);
        for (const cid of cSet) {
          targetsByPageCluster.set(`${lp}:${cid}`, null);
        }
      }
    }

    if (neededLocalPages.size === 0) {
      return {
        positions: new Float32Array(new ArrayBuffer(0)),
        indices: new Uint32Array(new ArrayBuffer(0)),
        extractMs: performance.now() - t0,
      };
    }

    // Fetch and decode ONLY the needed self-contained MZPG pages in parallel (zero page dependencies!).
    const orderedPages = [...neededLocalPages].sort((a, b) => a - b);
    const decodedPages = await Promise.all(
      orderedPages.map(async (localPage) => {
        const rawBytes = await mznStore.readRawPageBytes(
          meshInfo.resolvedAssetId,
          globalPageStart + localPage,
          signal
        );
        const decoded = await decodeMzpgToRawClusters(rawBytes, signal);
        return { localPage, decoded };
      })
    );
    signal.throwIfAborted();

    const outPositions: number[] = [];
    const outIndices: number[] = [];

    for (const { localPage, decoded } of decodedPages) {
      for (let cid = 0; cid < decoded.clusters.length; cid++) {
        const key = `${localPage}:${cid}`;
        if (!targetsByPageCluster.has(key)) {
          continue;
        }
        const filter = targetsByPageCluster.get(key) ?? null;
        const cl = decoded.clusters[cid]!;
        const remap = new Map<number, number>();
        const emitVertex = (lv: number): number => {
          let outId = remap.get(lv);
          if (outId === undefined) {
            outId = outPositions.length / 3;
            outPositions.push(cl.positions[lv * 3]!, cl.positions[lv * 3 + 1]!, cl.positions[lv * 3 + 2]!);
            remap.set(lv, outId);
          }
          return outId;
        };

        const triCount = cl.indices.length / 3;
        for (let t = 0; t < triCount; t++) {
          const lv0 = cl.indices[t * 3]!;
          const lv1 = cl.indices[t * 3 + 1]!;
          const lv2 = cl.indices[t * 3 + 2]!;
          if (!matchesClusterFeatureFilter(filter, t, lv0)) {
            continue;
          }
          outIndices.push(emitVertex(lv0), emitVertex(lv1), emitVertex(lv2));
        }
      }
    }

    const posBuf = new Float32Array(new ArrayBuffer(outPositions.length * 4));
    posBuf.set(outPositions);
    const idxBuf = new Uint32Array(new ArrayBuffer(outIndices.length * 4));
    idxBuf.set(outIndices);
    return { positions: posBuf, indices: idxBuf, extractMs: performance.now() - t0 };
  }
}
