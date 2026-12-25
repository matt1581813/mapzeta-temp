import type { DecodedFeaturePage } from '../../../shared/nanite/NativeStream.js';

const NONE = 0xffffffff;

export interface ClusterFeatureFilter {
  readonly mode: 0 | 1 | 2;
  readonly localId: number;
  readonly base: number;
  readonly elemCount: number;
  readonly widthBytes: 1 | 2 | 4;
  readonly emptySentinel: number;
  readonly dataView: DataView;
}

/** Parse one decoded MZFT page and return matching cluster filters for the requested localId. */
export function findMatchingClustersInMzftPage(
  page: DecodedFeaturePage,
  targetLocalId: number,
  allowedClusters?: ReadonlySet<number>
): Map<number, ClusterFeatureFilter> {
  const matches = new Map<number, ClusterFeatureFilter>();
  if (page.bytes === undefined) {
    if (page.constantLocalId === targetLocalId && allowedClusters !== undefined) {
      const emptyDv = new DataView(new ArrayBuffer(0));
      for (const cid of allowedClusters) {
        matches.set(cid, {
          mode: 0,
          localId: targetLocalId,
          base: targetLocalId,
          elemCount: 0,
          widthBytes: 4,
          emptySentinel: NONE,
          dataView: emptyDv,
        });
      }
    }
    return matches;
  }
  const dv = new DataView(page.bytes);
  const isV2Plus = page.version >= 2;
  const stride = isV2Plus ? 20 : 16;
  const count = dv.getUint32(0, true);
  const widthBytes: 1 | 2 | 4 =
    page.version === 1 ? 4 : page.localCount <= 255 ? 1 : page.localCount <= 65535 ? 2 : 4;
  const emptySentinel = widthBytes === 1 ? 0xff : widthBytes === 2 ? 0xffff : NONE;
  const readVal = (pos: number): number =>
    widthBytes === 1
      ? dv.getUint8(pos)
      : widthBytes === 2
        ? dv.getUint16(pos, true)
        : dv.getUint32(pos, true);

  for (let i = 0; i < count; i++) {
    const at = 4 + i * stride;
    if (at + stride > dv.byteLength) {
      break;
    }
    const cid = dv.getUint32(at, true);
    if (allowedClusters !== undefined && !allowedClusters.has(cid)) {
      continue;
    }
    const tris = dv.getUint32(at + 4, true);
    const mode = dv.getUint32(at + 8, true);
    const base = dv.getUint32(at + 12, true);
    const elemCount = isV2Plus ? dv.getUint32(at + 16, true) : tris;

    if (mode === 0) {
      if (base === targetLocalId) {
        matches.set(cid, {
          mode: 0,
          localId: targetLocalId,
          base,
          elemCount: 0,
          widthBytes,
          emptySentinel,
          dataView: dv,
        });
      }
    } else if (mode === 1 || (isV2Plus && mode === 2)) {
      let found = false;
      for (let e = 0; e < elemCount; e++) {
        const pos = base + e * widthBytes;
        if (pos + widthBytes > dv.byteLength) {
          break;
        }
        if (readVal(pos) === targetLocalId) {
          found = true;
          break;
        }
      }
      if (found) {
        matches.set(cid, {
          mode: mode as 1 | 2,
          localId: targetLocalId,
          base,
          elemCount,
          widthBytes,
          emptySentinel,
          dataView: dv,
        });
      }
    }
  }
  return matches;
}

/** Check whether a triangle (at local triangle index `t` with first vertex `v0`) matches the MZFT filter. */
export function matchesClusterFeatureFilter(
  filter: ClusterFeatureFilter | null,
  triangleIndex: number,
  vertex0Index: number
): boolean {
  if (filter === null || filter.mode === 0) {
    return true;
  }
  const idx = filter.mode === 1 ? triangleIndex : vertex0Index;
  if (idx >= filter.elemCount) {
    return false;
  }
  const posOff = filter.base + idx * filter.widthBytes;
  if (posOff + filter.widthBytes > filter.dataView.byteLength) {
    return false;
  }
  const val =
    filter.widthBytes === 1
      ? filter.dataView.getUint8(posOff)
      : filter.widthBytes === 2
        ? filter.dataView.getUint16(posOff, true)
        : filter.dataView.getUint32(posOff, true);
  return val === filter.localId && val !== filter.emptySentinel;
}
