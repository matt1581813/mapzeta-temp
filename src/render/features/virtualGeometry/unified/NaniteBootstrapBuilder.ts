import type { NativeGeometryData } from '../../../../shared/nanite/NativeGeometry.js';
import type { NativeLodDirectory, NativeLodGroup } from '../../../../shared/nanite/NativeLodDirectory.js';
import { nativeLodClusterStride } from '../../../../shared/nanite/NativeLodDirectory.js';
import { readPackedClusterBoxes } from '../readPackedClusterBoxes.js';

/**
 * Derive conservative cluster local-metre AABBs for unified HZB culling.
 * Uses packed FPackedCluster boxes when present, else quantized origin+bitrange, else clusterLod spheres, else sentinel.
 */
export function computeQuantizedClusterBoxes(
  data: NativeGeometryData,
  directory?: NativeLodDirectory,
  pageIndex?: number
): Float32Array<ArrayBuffer> {
  const packed = readPackedClusterBoxes(data);
  if (packed !== undefined) {
    return packed;
  }
  const count = data.clusterCount;
  const params = data.parameters;
  const out = new Float32Array(count * 8);
  let pageClusterBase = 0;
  if (directory !== undefined && pageIndex !== undefined) {
    for (let p = 0; p < pageIndex; p++) {
      pageClusterBase += Math.floor(
        directory.pages[p]!.clusters instanceof Uint32Array
          ? directory.pages[p]!.clusters.length / nativeLodClusterStride
          : directory.pages[p]!.clusters.length
      );
    }
  }
  const lod = directory?.clusterLod;
  const lodWords = lod === undefined ? undefined : lod instanceof Uint32Array ? lod : new Uint32Array(lod);
  const lodFloats =
    lodWords === undefined
      ? undefined
      : new Float32Array(lodWords.buffer, lodWords.byteOffset, lodWords.length);
  for (let c = 0; c < count; c++) {
    const pBase = c * 64;
    const bx = params[pBase + 17]!;
    const by = params[pBase + 18]!;
    const bz = params[pBase + 19]!;
    if (bx <= 21 && by <= 21 && bz <= 21) {
      const scale = 2 ** -(params[pBase + 20]! | 0) * 0.01;
      for (let axis = 0; axis < 3; axis++) {
        const bits = params[pBase + 17 + axis]!;
        const origin = params[pBase + 14 + axis]! | 0;
        const span = bits === 0 ? 0 : (1 << bits) - 1;
        const lo = origin * scale;
        const hi = (origin + span) * scale;
        const pad = 0.5 * scale + Math.max(Math.abs(lo), Math.abs(hi)) * 2 ** -22;
        out[c * 8 + axis] = lo - pad;
        out[c * 8 + 4 + axis] = hi + pad;
      }
      out[c * 8 + 3] = 1;
      continue;
    }
    if (lodFloats !== undefined && pageIndex !== undefined) {
      const idx = (pageClusterBase + c) * 5;
      const r = lodFloats[idx + 3]! * 0.01;
      const cx = lodFloats[idx]! * 0.01;
      const cy = lodFloats[idx + 1]! * 0.01;
      const cz = lodFloats[idx + 2]! * 0.01;
      const pad = Math.max(Math.abs(cx), Math.abs(cy), Math.abs(cz), r) * 2 ** -21;
      out[c * 8] = cx - r - pad;
      out[c * 8 + 1] = cy - r - pad;
      out[c * 8 + 2] = cz - r - pad;
      out[c * 8 + 4] = cx + r + pad;
      out[c * 8 + 5] = cy + r + pad;
      out[c * 8 + 6] = cz + r + pad;
      out[c * 8 + 3] = 1;
      continue;
    }
    // Sentinel lo.x > hi.x skips HZB occlusion so fallback clusters remain conservatively visible.
    out[c * 8] = 1;
    out[c * 8 + 4] = -1;
  }
  return out;
}

/**
 * Synthesize a 1-page v2 directory for bootstrap root geometry so it runs directly through NaniteSceneTable.
 * Returns undefined if the geometry has no renderable clusters.
 */
export function buildBootstrapRootDirectory(
  data: NativeGeometryData,
  key: string,
  boxes: Float32Array
): NativeLodDirectory<Uint32Array> | undefined {
  const clusterCount = data.clusterCount;
  const params = data.parameters;
  const pageRows = new Uint32Array(clusterCount * nativeLodClusterStride);
  const clusterLod = new Uint32Array(clusterCount * 5);
  const lodFloats = new Float32Array(clusterLod.buffer);

  const leafRuns: { firstCluster: number; numClusters: number }[] = [];
  let runStart = -1;
  let runCount = 0;

  for (let c = 0; c < clusterCount; c++) {
    const src = c * 64;
    const dst = c * nativeLodClusterStride;
    const vCount = params[src]!;
    const tCount = params[src + 1]!;
    const firstIndex = params[src + 24]!;
    const renderable = firstIndex !== 0xffffffff && tCount > 0;
    pageRows[dst] = vCount;
    pageRows[dst + 1] = tCount;
    pageRows[dst + 2] = (params[src + 29]! | (renderable ? 2 : 0)) >>> 0;
    pageRows[dst + 3] = params[src + 23]!;
    pageRows[dst + 4] = firstIndex;

    const minX = boxes[c * 8]!;
    const maxX = boxes[c * 8 + 4]!;
    if (minX <= maxX) {
      const minY = boxes[c * 8 + 1]!;
      const minZ = boxes[c * 8 + 2]!;
      const maxY = boxes[c * 8 + 5]!;
      const maxZ = boxes[c * 8 + 6]!;
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      const cz = (minZ + maxZ) * 0.5;
      const r = Math.hypot(maxX - cx, maxY - cy, maxZ - cz);
      lodFloats[c * 5] = cx * 100;
      lodFloats[c * 5 + 1] = cy * 100;
      lodFloats[c * 5 + 2] = cz * 100;
      lodFloats[c * 5 + 3] = r * 100;
    } else {
      lodFloats[c * 5 + 3] = 1e6;
    }
    clusterLod[c * 5 + 4] = 0;

    if (renderable) {
      if (runStart === -1) {
        runStart = c;
        runCount = 1;
      } else if (runCount === 256) {
        leafRuns.push({ firstCluster: runStart, numClusters: runCount });
        runStart = c;
        runCount = 1;
      } else {
        runCount++;
      }
    } else if (runStart !== -1) {
      leafRuns.push({ firstCluster: runStart, numClusters: runCount });
      runStart = -1;
      runCount = 0;
    }
  }
  if (runStart !== -1) {
    leafRuns.push({ firstCluster: runStart, numClusters: runCount });
  }
  if (leafRuns.length === 0) {
    return undefined;
  }

  const nodeCount = Math.ceil(leafRuns.length / 4);
  const hierarchy = new Uint32Array(nodeCount * 60);
  const hierarchyFloats = new Float32Array(hierarchy.buffer);
  const roots: number[] = [];
  const parts: NativeLodGroup['parts'][number][] = [];

  for (let node = 0; node < nodeCount; node++) {
    roots.push(node);
    const nodeBase = node * 60;
    for (let child = 0; child < 4; child++) {
      const partIdx = node * 4 + child;
      if (partIdx >= leafRuns.length) {
        break;
      }
      const run = leafRuns[partIdx]!;
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      let sentinel = false;
      for (let i = 0; i < run.numClusters; i++) {
        const c = run.firstCluster + i;
        const loX = boxes[c * 8]!;
        const hiX = boxes[c * 8 + 4]!;
        if (loX > hiX) {
          sentinel = true;
          break;
        }
        minX = Math.min(minX, loX);
        minY = Math.min(minY, boxes[c * 8 + 1]!);
        minZ = Math.min(minZ, boxes[c * 8 + 2]!);
        maxX = Math.max(maxX, hiX);
        maxY = Math.max(maxY, boxes[c * 8 + 5]!);
        maxZ = Math.max(maxZ, boxes[c * 8 + 6]!);
      }
      const sphereOut = nodeBase + child * 4;
      const misc0Out = nodeBase + 16 + child * 4;
      const misc1Out = nodeBase + 32 + child * 4;
      if (sentinel) {
        hierarchyFloats[sphereOut + 3] = 1e6;
        hierarchyFloats[misc1Out] = -1;
      } else {
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const cz = (minZ + maxZ) * 0.5;
        const ex = maxX - cx;
        const ey = maxY - cy;
        const ez = maxZ - cz;
        const r = Math.hypot(ex, ey, ez);
        hierarchyFloats[sphereOut] = cx * 100;
        hierarchyFloats[sphereOut + 1] = cy * 100;
        hierarchyFloats[sphereOut + 2] = cz * 100;
        hierarchyFloats[sphereOut + 3] = r * 100;
        hierarchyFloats[misc0Out] = cx * 100;
        hierarchyFloats[misc0Out + 1] = cy * 100;
        hierarchyFloats[misc0Out + 2] = cz * 100;
        hierarchyFloats[misc1Out] = ex * 100;
        hierarchyFloats[misc1Out + 1] = ey * 100;
        hierarchyFloats[misc1Out + 2] = ez * 100;
      }
      // Binary16 minError = 0 in upper 16 bits and +Infinity maxParentError (0x7c00) in lower 16 bits.
      hierarchy[misc0Out + 3] = 0x00007c00;
      hierarchy[nodeBase + 48 + child * 3] = 0;
      hierarchy[nodeBase + 48 + child * 3 + 1] = (run.numClusters & 511) << 16;
      parts.push({
        page: 0,
        firstCluster: run.firstCluster,
        numClusters: run.numClusters,
        leafCounter: 0,
        locations: [node * 4 + child],
      });
    }
  }

  return {
    format: 'native-lod-directory-v2',
    engineCommit: '',
    resource: key,
    hierarchy,
    roots,
    rootReferences: [],
    pageRanges: [0, clusterCount],
    groups: [{ pages: [0], parts, parents: [] }],
    vertexCount: data.vertexCount,
    indexCount: data.triangleCount * 3,
    clusterLod,
    pages: [
      {
        byteLength: data.source.byteLength,
        dependencies: [],
        vertexBase: 0,
        indexBase: 0,
        vertexCount: data.vertexCount,
        triangleCount: data.triangleCount,
        clusters: pageRows,
      },
    ],
  };
}
