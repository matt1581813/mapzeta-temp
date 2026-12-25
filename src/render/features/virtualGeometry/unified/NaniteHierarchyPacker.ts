import type { NativeLodDirectory } from '../../../../shared/nanite/NativeLodDirectory.js';
import { nativeLodClusterStride } from '../../../../shared/nanite/NativeLodDirectory.js';
import {
  MZDR_NODE_FLAG_INTERNAL,
  MZDR_NODE_FLAG_LEAF,
  type MznMeshDirectoryView,
} from '../../../../shared/nanite/MznFormat.js';
import {
  NANITE_CHILD_FLAG_STOP_DESCENT,
  NANITE_CLUSTER_LOD_WORDS,
  NANITE_NODE_CHILD_WORDS,
  NANITE_RESOURCE_RECORD_WORDS,
} from './NaniteLimits.js';

export const binary16Table = new Float32Array(65536);
for (let i = 0; i < 65536; i++) {
  const e = (i >>> 10) & 31;
  const m = i & 1023;
  binary16Table[i] =
    ((i & 0x8000) !== 0 ? -1 : 1) *
    (e === 31 ? Infinity : e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15));
}

const _halfScratchF32 = new Float32Array(1);
const _halfScratchU32 = new Uint32Array(_halfScratchF32.buffer);

/** Conservative round-up conversion of a non-negative float32 to IEEE 754 binary16. */
export function floatToHalfCeil(value: number): number {
  if (!(value > 0)) {
    return 0;
  }
  if (!Number.isFinite(value) || value >= 65504) {
    return 0x7bff;
  }
  _halfScratchF32[0] = value;
  const bits = _halfScratchU32[0]!;
  const exp32 = (bits >>> 23) & 0xff;
  const mant32 = bits & 0x7fffff;
  let exp16 = exp32 - 127 + 15;
  if (exp16 <= 0) {
    if (exp16 < -10) {
      return 1;
    }
    const fullMant = 0x800000 | mant32;
    const shift = 14 - exp16;
    const q = (fullMant + ((1 << shift) - 1)) >>> shift;
    return q;
  }
  if (exp16 >= 31) {
    return 0x7bff;
  }
  let mant16 = mant32 >>> 13;
  if ((mant32 & 0x1fff) !== 0) {
    mant16++;
    if (mant16 === 1024) {
      mant16 = 0;
      exp16++;
      if (exp16 >= 31) {
        return 0x7bff;
      }
    }
  }
  return (exp16 << 10) | mant16;
}

export interface ValidatedDirectoryLayout {
  readonly nodeCount: number;
  readonly clusterCount: number;
  readonly pageCount: number;
  readonly levelCount: number;
  readonly groupCount: number;
  readonly partCount: number;
  readonly groupPageListCount: number;
  readonly locations: number;
  readonly partBase: Uint32Array;
  readonly locationGroup: Int32Array;
  readonly locationPart: Int32Array;
  readonly partCounters: Int32Array;
  readonly pageClusterBase: Uint32Array;
  readonly clusterPage: Uint32Array;
  readonly clusterTriCount: Uint32Array;
  readonly streamingLeaf: Uint8Array;
  readonly dependentGroups: readonly (readonly number[])[];
  readonly nodeWords: number;
  readonly clusterLodWords: number;
  readonly rootsWords: number;
  readonly groupPageRangesWords: number;
  readonly groupPageListWords: number;
  readonly hierarchyWords: number;
  readonly pageReadyWords: number;
  readonly groupReadyWords: number;
  readonly partCountersWords: number;
  readonly streamingLeafWords: number;
  readonly residencyWords: number;
}

/**
 * Validate a v2 NativeLodDirectory tree topology (no internal node DAGs), compute depths,
 * flatten page/group/part tables, and compute exact hierarchy and residency word spans.
 */
export function analyzeDirectoryForRegistration(directory: NativeLodDirectory): ValidatedDirectoryLayout {
  if (directory.format !== 'native-lod-directory-v2' || directory.clusterLod === undefined) {
    throw new Error('Dynamic native LOD requires v2 cluster error metadata.');
  }
  const nodeCount = directory.hierarchy.length / 60;
  const clusterCount = directory.clusterLod.length / 5;
  const pageCount = directory.pages.length;
  if (
    !Number.isInteger(nodeCount) ||
    nodeCount < 1 ||
    nodeCount >= 0x10000000 ||
    !Number.isInteger(clusterCount) ||
    clusterCount < 1 ||
    clusterCount > 0xffffffff ||
    !Number.isInteger(pageCount) ||
    pageCount < 1 ||
    pageCount > 0xffffffff
  ) {
    throw new RangeError('Native resource dimensions exceed 32-bit unified Nanite scene limits.');
  }
  if (directory.roots.length < 1) {
    throw new RangeError('Native resource must define at least one root hierarchy node.');
  }

  // Longest-path tree layering and shared-internal-node guard.
  const depths = new Int16Array(nodeCount).fill(-1);
  const parentCount = new Uint32Array(nodeCount);
  const visit = (node: number, depth: number): void => {
    if (depth <= depths[node]!) {
      return;
    }
    depths[node] = depth;
    for (let child = 0; child < 4; child++) {
      if (directory.hierarchy[node * 60 + 48 + child * 3] === 0xffffffff) {
        const childNode = directory.hierarchy[node * 60 + 32 + child * 4 + 3]!;
        parentCount[childNode] = parentCount[childNode]! + 1;
        if (parentCount[childNode]! > 1) {
          throw new Error(
            `Unified hierarchy node DAG detected (resource=${directory.resource}, childNode=${childNode}, parents=${parentCount[childNode]}).`
          );
        }
        visit(childNode, depth + 1);
      }
    }
  };
  for (const root of directory.roots) {
    if (parentCount[root]! > 0) {
      throw new Error(`Hierarchy root node ${root} also has an internal parent edge.`);
    }
    parentCount[root] = 1;
    visit(root, 0);
  }
  let levelCount = 0;
  for (const depth of depths) {
    levelCount = Math.max(levelCount, depth + 1);
  }

  const groupCount = directory.groups.length;
  const partBase = new Uint32Array(groupCount + 1);
  let partCount = 0;
  let groupPageListCount = 0;
  for (let g = 0; g < groupCount; g++) {
    const grp = directory.groups[g]!;
    partBase[g] = partCount;
    partCount += grp.parts.length;
    groupPageListCount += grp.pages.length;
  }
  partBase[groupCount] = partCount;

  const locations = nodeCount * 4;
  const locationGroup = new Int32Array(locations).fill(-1);
  const locationPart = new Int32Array(locations).fill(-1);
  const partCounters = new Int32Array(partCount);
  for (let g = 0; g < groupCount; g++) {
    const parts = directory.groups[g]!.parts;
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p]!;
      if (part.numClusters > 0x3fff) {
        throw new RangeError('Hierarchy leaf part cluster count exceeds 14-bit limit (16383).');
      }
      const idx = partBase[g]! + p;
      const leaf = part.leafCounter;
      partCounters[idx] = (leaf << 16) >> 16;
      for (const loc of part.locations) {
        locationGroup[loc] = g;
        locationPart[loc] = idx;
      }
    }
  }

  const pageClusterBase = new Uint32Array(pageCount + 1);
  const clusterPage = new Uint32Array(clusterCount);
  const clusterTriCount = new Uint32Array(clusterCount);
  const streamingLeaf = new Uint8Array(clusterCount);
  let cCursor = 0;
  for (let p = 0; p < pageCount; p++) {
    pageClusterBase[p] = cCursor;
    const rows = directory.pages[p]!.clusters;
    if (rows instanceof Uint32Array) {
      for (let i = 0; i < rows.length; i += nativeLodClusterStride) {
        clusterPage[cCursor] = p;
        clusterTriCount[cCursor] = rows[i + 1]!;
        streamingLeaf[cCursor] = (rows[i + 2]! & 2) !== 0 ? 1 : 0;
        cCursor++;
      }
    } else {
      for (const row of rows) {
        clusterPage[cCursor] = p;
        clusterTriCount[cCursor] = row.triangles;
        streamingLeaf[cCursor] = (row.flags & 2) !== 0 ? 1 : 0;
        cCursor++;
      }
    }
  }
  pageClusterBase[pageCount] = cCursor;
  if (cCursor !== clusterCount) {
    throw new RangeError('Directory page cluster count disagrees with clusterLod length.');
  }

  const dependentGroups: number[][] = Array.from({ length: pageCount }, () => []);
  for (let g = 0; g < groupCount; g++) {
    for (const page of directory.groups[g]!.pages) {
      dependentGroups[page]!.push(g);
    }
  }

  const nodeWords = nodeCount * 4 * NANITE_NODE_CHILD_WORDS;
  const clusterLodWords = clusterCount * NANITE_CLUSTER_LOD_WORDS;
  const rootsWords = directory.roots.length;
  const groupPageRangesWords = groupCount * 2;
  const groupPageListWords = groupPageListCount;
  const hierarchyWords = nodeWords + clusterLodWords + rootsWords + groupPageRangesWords + groupPageListWords;

  const pageReadyWords = Math.ceil(pageCount / 32);
  const groupReadyWords = Math.ceil(Math.max(1, groupCount) / 32);
  const partCountersWords = partCount;
  const streamingLeafWords = Math.ceil(clusterCount / 32);
  const residencyWords =
    pageReadyWords + groupReadyWords + partCountersWords + streamingLeafWords + clusterCount;

  return {
    nodeCount,
    clusterCount,
    pageCount,
    levelCount,
    groupCount,
    partCount,
    groupPageListCount,
    locations,
    partBase,
    locationGroup,
    locationPart,
    partCounters,
    pageClusterBase,
    clusterPage,
    clusterTriCount,
    streamingLeaf,
    dependentGroups,
    nodeWords,
    clusterLodWords,
    rootsWords,
    groupPageRangesWords,
    groupPageListWords,
    hierarchyWords,
    pageReadyWords,
    groupReadyWords,
    partCountersWords,
    streamingLeafWords,
    residencyWords,
  };
}

/**
 * Pack hierarchy nodes, non-monotonic stop-descent flags, root tight AABB, cluster LOD records,
 * group page lists, initial residency tables, and the 24-word ResourceRecord directly into the
 * caller's flat scene table buffers.
 */
export function packResourceTables(
  directory: NativeLodDirectory,
  layout: ValidatedDirectoryLayout,
  resourceSlot: number,
  hierarchyOffset: number,
  residencyOffset: number,
  hw: Uint32Array,
  hf: Float32Array,
  rw: Uint32Array,
  resW: Uint32Array,
  resF: Float32Array
): { readonly hasStopDescent: boolean } {
  const {
    nodeCount,
    clusterCount,
    pageCount,
    levelCount,
    groupCount,
    partCount,
    locations,
    partBase,
    locationGroup,
    locationPart,
    partCounters,
    pageClusterBase,
    clusterPage,
    clusterTriCount,
    streamingLeaf,
    nodeWords,
    clusterLodWords,
    rootsWords,
    groupPageRangesWords,
    hierarchyWords,
    pageReadyWords,
    groupReadyWords,
    partCountersWords,
    streamingLeafWords,
  } = layout;

  const nodeBase = hierarchyOffset;
  const clusterLodBase = nodeBase + nodeWords;
  const rootsBase = clusterLodBase + clusterLodWords;
  const groupPageRangesBase = rootsBase + rootsWords;
  const groupPageListBase = groupPageRangesBase + groupPageRangesWords;

  const hWordsSrc =
    directory.hierarchy instanceof Uint32Array ? directory.hierarchy : new Uint32Array(directory.hierarchy);
  const hFloatsSrc = new Float32Array(hWordsSrc.buffer, hWordsSrc.byteOffset, hWordsSrc.length);
  const lodWordsSrc =
    directory.clusterLod instanceof Uint32Array
      ? directory.clusterLod
      : new Uint32Array(directory.clusterLod!);
  const lodFloatsSrc = new Float32Array(lodWordsSrc.buffer, lodWordsSrc.byteOffset, lodWordsSrc.length);

  hw.fill(0, hierarchyOffset, hierarchyOffset + hierarchyWords);

  for (let loc = 0; loc < locations; loc++) {
    const node = loc >>> 2;
    const child = loc & 3;
    const sphereSrc = node * 60 + child * 4;
    const misc0Src = node * 60 + 16 + child * 4;
    const misc1Src = node * 60 + 32 + child * 4;
    const out = nodeBase + loc * NANITE_NODE_CHILD_WORDS;

    hf[out] = hFloatsSrc[sphereSrc]! * 0.01;
    hf[out + 1] = hFloatsSrc[sphereSrc + 1]! * 0.01;
    hf[out + 2] = hFloatsSrc[sphereSrc + 2]! * 0.01;
    hf[out + 3] = hFloatsSrc[sphereSrc + 3]! * 0.01;

    const bx = hFloatsSrc[misc0Src]! * 0.01;
    const by = hFloatsSrc[misc0Src + 1]! * 0.01;
    const bz = hFloatsSrc[misc0Src + 2]! * 0.01;
    const ex = hFloatsSrc[misc1Src]! * 0.01;
    const ey = hFloatsSrc[misc1Src + 1]! * 0.01;
    const ez = hFloatsSrc[misc1Src + 2]! * 0.01;
    hf[out + 4] = bx;
    hf[out + 5] = by;
    hf[out + 6] = bz;

    const errors = hWordsSrc[misc0Src + 3]!;
    hf[out + 7] = Math.abs(binary16Table[errors >>> 16]!) * 0.01;
    if (
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      !Number.isFinite(bz) ||
      !Number.isFinite(ex) ||
      !Number.isFinite(ey) ||
      !Number.isFinite(ez) ||
      ex < 0 ||
      ey < 0 ||
      ez < 0
    ) {
      hf[out + 8] = -1;
      hf[out + 9] = -1;
      hf[out + 10] = -1;
    } else {
      hf[out + 8] = ex;
      hf[out + 9] = ey;
      hf[out + 10] = ez;
    }
    hf[out + 11] = binary16Table[errors & 65535]! * 0.01;

    const range = hWordsSrc[node * 60 + 48 + child * 3]!;
    const count = (hWordsSrc[node * 60 + 48 + child * 3 + 1]! >>> 16) & 511;
    if (range === 0xffffffff) {
      hw[out + 12] = 1;
      hw[out + 13] = hWordsSrc[misc1Src + 3]!;
    } else if (range !== 0 || count !== 0) {
      const group = locationGroup[loc]!;
      const partIndex = locationPart[loc]!;
      const part = directory.groups[group]!.parts[partIndex - partBase[group]!]!;
      hw[out + 12] = 2 | ((part.numClusters & 0x3fff) << 2);
      hw[out + 13] = pageClusterBase[part.page]! + part.firstCluster;
      hw[out + 14] = group;
      hw[out + 15] = partIndex;
    }
  }

  // Mark internal links whose children violate monotonic LOD error or sphere containment.
  let hasStopDescent = false;
  for (let loc = 0; loc < locations; loc++) {
    const out = nodeBase + loc * NANITE_NODE_CHILD_WORDS;
    if ((hw[out + 12]! & 3) !== 1) {
      continue;
    }
    const pMaxErr = hf[out + 11]!;
    const pcx = hf[out]!;
    const pcy = hf[out + 1]!;
    const pcz = hf[out + 2]!;
    const pr = hf[out + 3]!;
    const childNode = hw[out + 13]!;
    let stopDescent = false;
    for (let ch = 0; ch < 4; ch++) {
      const cOut = nodeBase + (childNode * 4 + ch) * NANITE_NODE_CHILD_WORDS;
      if ((hw[cOut + 12]! & 3) === 0) {
        continue;
      }
      const cMaxErr = hf[cOut + 11]!;
      const ccx = hf[cOut]!;
      const ccy = hf[cOut + 1]!;
      const ccz = hf[cOut + 2]!;
      const cr = hf[cOut + 3]!;
      if (
        cMaxErr > pMaxErr * (1 + 1e-4) ||
        Math.hypot(ccx - pcx, ccy - pcy, ccz - pcz) + cr > pr * (1 + 1e-4) + 1e-4
      ) {
        stopDescent = true;
        break;
      }
    }
    if (stopDescent) {
      hw[out + 12] = (hw[out + 12]! | NANITE_CHILD_FLAG_STOP_DESCENT) >>> 0;
      hasStopDescent = true;
    }
  }

  // Derive resource-wide tight local AABB across root node children.
  let boundsMinX = Infinity;
  let boundsMinY = Infinity;
  let boundsMinZ = Infinity;
  let boundsMaxX = -Infinity;
  let boundsMaxY = -Infinity;
  let boundsMaxZ = -Infinity;
  let rootSentinel = false;
  for (let r = 0; r < rootsWords; r++) {
    const rootNode = directory.roots[r]!;
    hw[rootsBase + r] = rootNode;
    for (let ch = 0; ch < 4; ch++) {
      const out = nodeBase + (rootNode * 4 + ch) * NANITE_NODE_CHILD_WORDS;
      if ((hw[out + 12]! & 3) === 0) {
        continue;
      }
      const ex = hf[out + 8]!;
      if (ex < 0) {
        rootSentinel = true;
        break;
      }
      const bx = hf[out + 4]!;
      const by = hf[out + 5]!;
      const bz = hf[out + 6]!;
      const ey = hf[out + 9]!;
      const ez = hf[out + 10]!;
      boundsMinX = Math.min(boundsMinX, bx - ex);
      boundsMinY = Math.min(boundsMinY, by - ey);
      boundsMinZ = Math.min(boundsMinZ, bz - ez);
      boundsMaxX = Math.max(boundsMaxX, bx + ex);
      boundsMaxY = Math.max(boundsMaxY, by + ey);
      boundsMaxZ = Math.max(boundsMaxZ, bz + ez);
    }
    if (rootSentinel) {
      break;
    }
  }
  if (rootSentinel || !(boundsMinX <= boundsMaxX)) {
    boundsMinX = 1;
    boundsMinY = 1;
    boundsMinZ = 1;
    boundsMaxX = -1;
    boundsMaxY = -1;
    boundsMaxZ = -1;
  }

  for (let c = 0; c < clusterCount; c++) {
    const src = c * 5;
    const out = clusterLodBase + c * NANITE_CLUSTER_LOD_WORDS;
    hf[out] = lodFloatsSrc[src]! * 0.01;
    hf[out + 1] = lodFloatsSrc[src + 1]! * 0.01;
    hf[out + 2] = lodFloatsSrc[src + 2]! * 0.01;
    hf[out + 3] = lodFloatsSrc[src + 3]! * 0.01;
    hf[out + 4] = binary16Table[lodWordsSrc[src + 4]! & 65535]! * 0.01;
    hw[out + 5] = clusterPage[c]!;
    hw[out + 6] = clusterTriCount[c]!;
  }

  let pgCursor = 0;
  for (let g = 0; g < groupCount; g++) {
    const pages = directory.groups[g]!.pages;
    hw[groupPageRangesBase + g * 2] = pgCursor;
    hw[groupPageRangesBase + g * 2 + 1] = pages.length;
    for (let i = 0; i < pages.length; i++) {
      hw[groupPageListBase + pgCursor++] = pages[i]!;
    }
  }

  // Populate initial residencyData.
  const pageReadyWordBase = residencyOffset;
  const groupReadyWordBase = pageReadyWordBase + pageReadyWords;
  const partCounterBase = groupReadyWordBase + groupReadyWords;
  const streamingLeafWordBase = partCounterBase + partCountersWords;
  const clusterSlotBase = streamingLeafWordBase + streamingLeafWords;

  rw.fill(0, residencyOffset, streamingLeafWordBase + streamingLeafWords);
  for (let p = 0; p < partCount; p++) {
    rw[partCounterBase + p] = partCounters[p]! >>> 0;
  }
  for (let c = 0; c < clusterCount; c++) {
    if (streamingLeaf[c] !== 0) {
      const w = streamingLeafWordBase + (c >>> 5);
      rw[w] = (rw[w]! | (1 << (c & 31))) >>> 0;
    }
  }
  rw.fill(0xffffffff, clusterSlotBase, clusterSlotBase + clusterCount);

  // Write 24-word ResourceRecord.
  const rBase = resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
  resW.set(
    [
      nodeCount,
      clusterCount,
      pageCount,
      levelCount,
      rootsWords,
      nodeBase,
      clusterLodBase,
      rootsBase,
      groupPageRangesBase,
      groupPageListBase,
      pageReadyWordBase,
      groupReadyWordBase,
      partCounterBase,
      streamingLeafWordBase,
      clusterSlotBase,
      0,
    ],
    rBase
  );
  resF[rBase + 16] = boundsMinX;
  resF[rBase + 17] = boundsMinY;
  resF[rBase + 18] = boundsMinZ;
  resF[rBase + 19] = boundsMaxX;
  resF[rBase + 20] = boundsMaxY;
  resF[rBase + 21] = boundsMaxZ;
  resW[rBase + 22] = 0;
  resW[rBase + 23] = 0;

  return { hasStopDescent };
}

/**
 * Validate a zero-copy SI-meter `f32` `MZN v1` (`MZDR`) directory without legacy 64-page /
 * 8192-cluster / 512-node limits or Int16 overflows.
 */
export function analyzeMznDirectoryForRegistration(
  directory: MznMeshDirectoryView
): ValidatedDirectoryLayout {
  const { nodeCount, clusterCount, localPageCount: pageCount, groupCount, partCount } = directory;
  if (
    nodeCount < 1 ||
    nodeCount >= 0x10000000 ||
    clusterCount < 1 ||
    pageCount < 1 ||
    pageCount > 65535 ||
    directory.rootCount < 1
  ) {
    throw new RangeError('MZN directory dimensions exceed unified Nanite scene limits.');
  }

  const depths = new Int32Array(nodeCount).fill(-1);
  const parentCount = new Uint32Array(nodeCount);
  const nw = directory.nodeWords;
  const visit = (node: number, depth: number): void => {
    if (depth <= depths[node]!) {
      return;
    }
    depths[node] = depth;
    for (let ch = 0; ch < 4; ch++) {
      const base = (node * 4 + ch) * 16;
      const flags = nw[base + 12]!;
      if ((flags & MZDR_NODE_FLAG_INTERNAL) !== 0) {
        const childNode = nw[base + 13]!;
        if (childNode >= nodeCount) {
          throw new RangeError(`MZN hierarchy childNode ${childNode} out of bounds (${nodeCount}).`);
        }
        parentCount[childNode] = parentCount[childNode]! + 1;
        if (parentCount[childNode]! > 1) {
          throw new Error(
            `MZN hierarchy node DAG detected (mesh=${directory.meshIndex}, childNode=${childNode}).`
          );
        }
        visit(childNode, depth + 1);
      }
    }
  };
  for (let r = 0; r < directory.rootCount; r++) {
    const root = directory.roots[r]!;
    if (root >= nodeCount) {
      throw new RangeError(`MZN root node ${root} out of bounds (${nodeCount}).`);
    }
    if (parentCount[root]! > 0) {
      throw new Error(`MZN root node ${root} also has an internal parent edge.`);
    }
    parentCount[root] = 1;
    visit(root, 0);
  }
  let levelCount = 0;
  for (let i = 0; i < nodeCount; i++) {
    levelCount = Math.max(levelCount, depths[i]! + 1);
  }

  const partBase = new Uint32Array(groupCount + 1);
  const gArr = directory.groups;
  for (let g = 0; g < groupCount; g++) {
    partBase[g] = gArr[g * 6 + 2]!;
  }
  partBase[groupCount] = partCount;

  const locations = nodeCount * 4;
  const locationGroup = new Int32Array(locations).fill(-1);
  const locationPart = new Int32Array(locations).fill(-1);
  const partCounters = new Int32Array(partCount);
  const pArr = directory.parts;
  const pLocs = directory.partLocations;

  for (let g = 0; g < groupCount; g++) {
    const pStart = gArr[g * 6 + 2]!;
    const pCnt = gArr[g * 6 + 3]!;
    for (let p = 0; p < pCnt; p++) {
      const idx = pStart + p;
      const numClusters = pArr[idx * 6 + 2]!;
      if (numClusters > 0x3fff) {
        throw new RangeError('MZN leaf part cluster count exceeds 14-bit limit (16383).');
      }
      partCounters[idx] = pArr[idx * 6 + 3]! | 0;
      const locOff = pArr[idx * 6 + 4]!;
      const locCnt = pArr[idx * 6 + 5]!;
      for (let li = 0; li < locCnt; li++) {
        const loc = pLocs[locOff + li]!;
        if (loc >= locations) {
          throw new RangeError(`MZN part location ${loc} out of bounds (${locations}).`);
        }
        locationGroup[loc] = g;
        locationPart[loc] = idx;
      }
    }
  }

  const pageClusterBase = new Uint32Array(pageCount + 1);
  pageClusterBase.set(directory.pageClusterOffsets);
  const clusterPage = new Uint32Array(clusterCount);
  const clusterTriCount = new Uint32Array(clusterCount);
  const streamingLeaf = new Uint8Array(clusterCount);
  streamingLeaf.fill(1);
  for (let p = 0; p < pageCount; p++) {
    const cStart = pageClusterBase[p]!;
    const cEnd = pageClusterBase[p + 1]!;
    for (let c = cStart; c < cEnd; c++) {
      clusterPage[c] = p;
      // Actual drawn cluster triangle counts live inside ClusterRecord; 128 is conservative metadata bound.
      clusterTriCount[c] = 128;
    }
  }

  const dependentGroups: number[][] = Array.from({ length: pageCount }, () => []);
  const gPageList = directory.groupPageList;
  for (let g = 0; g < groupCount; g++) {
    const plOff = gArr[g * 6]!;
    const plCnt = gArr[g * 6 + 1]!;
    for (let i = 0; i < plCnt; i++) {
      const pg = gPageList[plOff + i]!;
      if (pg >= pageCount) {
        throw new RangeError(`MZN group ${g} page ${pg} out of bounds (${pageCount}).`);
      }
      dependentGroups[pg]!.push(g);
    }
  }

  const nodeWords = nodeCount * 4 * NANITE_NODE_CHILD_WORDS;
  const clusterLodWords = clusterCount * NANITE_CLUSTER_LOD_WORDS;
  const rootsWords = directory.rootCount;
  const groupPageRangesWords = groupCount * 2;
  const groupPageListWords = directory.groupPageLinkCount;
  const hierarchyWords = nodeWords + clusterLodWords + rootsWords + groupPageRangesWords + groupPageListWords;

  const pageReadyWords = Math.ceil(pageCount / 32);
  const groupReadyWords = Math.ceil(Math.max(1, groupCount) / 32);
  const partCountersWords = partCount;
  const streamingLeafWords = Math.ceil(clusterCount / 32);
  const residencyWords =
    pageReadyWords + groupReadyWords + partCountersWords + streamingLeafWords + clusterCount;

  return {
    nodeCount,
    clusterCount,
    pageCount,
    levelCount,
    groupCount,
    partCount,
    groupPageListCount: directory.groupPageLinkCount,
    locations,
    partBase,
    locationGroup,
    locationPart,
    partCounters,
    pageClusterBase,
    clusterPage,
    clusterTriCount,
    streamingLeaf,
    dependentGroups,
    nodeWords,
    clusterLodWords,
    rootsWords,
    groupPageRangesWords,
    groupPageListWords,
    hierarchyWords,
    pageReadyWords,
    groupReadyWords,
    partCountersWords,
    streamingLeafWords,
    residencyWords,
  };
}

/**
 * Pack a zero-copy SI-meter `f32` `MZN v1` directory directly into shared GPU scene tables
 * with zero centimeter `× 0.01` scaling and zero `binary16` error quantization.
 */
export function packMznResourceTables(
  directory: MznMeshDirectoryView,
  layout: ValidatedDirectoryLayout,
  resourceSlot: number,
  hierarchyOffset: number,
  residencyOffset: number,
  hw: Uint32Array,
  hf: Float32Array,
  rw: Uint32Array,
  resW: Uint32Array,
  resF: Float32Array
): { readonly hasStopDescent: boolean } {
  const {
    nodeCount,
    clusterCount,
    pageCount,
    levelCount,
    groupCount,
    partCount,
    locations,
    locationGroup,
    locationPart,
    partCounters,
    pageClusterBase,
    clusterPage,
    clusterTriCount,
    streamingLeaf,
    nodeWords,
    clusterLodWords,
    rootsWords,
    groupPageRangesWords,
    hierarchyWords,
    pageReadyWords,
    groupReadyWords,
    partCountersWords,
    streamingLeafWords,
  } = layout;

  const nodeBase = hierarchyOffset;
  const clusterLodBase = nodeBase + nodeWords;
  const rootsBase = clusterLodBase + clusterLodWords;
  const groupPageRangesBase = rootsBase + rootsWords;
  const groupPageListBase = groupPageRangesBase + groupPageRangesWords;

  hw.fill(0, hierarchyOffset, hierarchyOffset + hierarchyWords);

  const srcW = directory.nodeWords;
  const srcF = directory.nodeFloats;
  const pArr = directory.parts;

  for (let loc = 0; loc < locations; loc++) {
    const src = loc * 16;
    const out = nodeBase + loc * NANITE_NODE_CHILD_WORDS;
    const flags = srcW[src + 12]!;
    if (flags === 0) {
      continue;
    }

    hf[out] = srcF[src]!;
    hf[out + 1] = srcF[src + 1]!;
    hf[out + 2] = srcF[src + 2]!;
    hf[out + 3] = srcF[src + 3]!;
    hf[out + 4] = srcF[src + 4]!;
    hf[out + 5] = srcF[src + 5]!;
    hf[out + 6] = srcF[src + 6]!;
    hf[out + 7] = Math.abs(srcF[src + 7]!);

    const ex = srcF[src + 8]!;
    const ey = srcF[src + 9]!;
    const ez = srcF[src + 10]!;
    if (!Number.isFinite(ex) || !Number.isFinite(ey) || !Number.isFinite(ez) || ex < 0 || ey < 0 || ez < 0) {
      hf[out + 8] = -1;
      hf[out + 9] = -1;
      hf[out + 10] = -1;
    } else {
      hf[out + 8] = ex;
      hf[out + 9] = ey;
      hf[out + 10] = ez;
    }
    hf[out + 11] = srcF[src + 11]!;

    if ((flags & MZDR_NODE_FLAG_INTERNAL) !== 0) {
      hw[out + 12] = 1;
      hw[out + 13] = srcW[src + 13]!;
    } else if ((flags & MZDR_NODE_FLAG_LEAF) !== 0) {
      const group = locationGroup[loc]!;
      const partIndex = locationPart[loc]!;
      const partPage = pArr[partIndex * 6]!;
      const firstCluster = pArr[partIndex * 6 + 1]!;
      const numClusters = pArr[partIndex * 6 + 2]!;
      hw[out + 12] = (2 | ((numClusters & 0x3fff) << 2)) >>> 0;
      hw[out + 13] = (pageClusterBase[partPage]! + firstCluster) >>> 0;
      hw[out + 14] = group >>> 0;
      hw[out + 15] = partIndex >>> 0;
    }
  }

  let hasStopDescent = false;
  for (let loc = 0; loc < locations; loc++) {
    const out = nodeBase + loc * NANITE_NODE_CHILD_WORDS;
    if ((hw[out + 12]! & 3) !== 1) {
      continue;
    }
    const pMaxErr = hf[out + 11]!;
    const pcx = hf[out]!;
    const pcy = hf[out + 1]!;
    const pcz = hf[out + 2]!;
    const pr = hf[out + 3]!;
    const childNode = hw[out + 13]!;
    let stopDescent = false;
    for (let ch = 0; ch < 4; ch++) {
      const cOut = nodeBase + (childNode * 4 + ch) * NANITE_NODE_CHILD_WORDS;
      if ((hw[cOut + 12]! & 3) === 0) {
        continue;
      }
      const cMaxErr = hf[cOut + 11]!;
      const ccx = hf[cOut]!;
      const ccy = hf[cOut + 1]!;
      const ccz = hf[cOut + 2]!;
      const cr = hf[cOut + 3]!;
      if (
        cMaxErr > pMaxErr * (1 + 1e-4) ||
        Math.hypot(ccx - pcx, ccy - pcy, ccz - pcz) + cr > pr * (1 + 1e-4) + 1e-4
      ) {
        stopDescent = true;
        break;
      }
    }
    if (stopDescent) {
      hw[out + 12] = (hw[out + 12]! | NANITE_CHILD_FLAG_STOP_DESCENT) >>> 0;
      hasStopDescent = true;
    }
  }

  let boundsMinX = Infinity;
  let boundsMinY = Infinity;
  let boundsMinZ = Infinity;
  let boundsMaxX = -Infinity;
  let boundsMaxY = -Infinity;
  let boundsMaxZ = -Infinity;
  let rootSentinel = false;
  for (let r = 0; r < rootsWords; r++) {
    const rootNode = directory.roots[r]!;
    hw[rootsBase + r] = rootNode;
    for (let ch = 0; ch < 4; ch++) {
      const out = nodeBase + (rootNode * 4 + ch) * NANITE_NODE_CHILD_WORDS;
      if ((hw[out + 12]! & 3) === 0) {
        continue;
      }
      const ex = hf[out + 8]!;
      if (ex < 0) {
        rootSentinel = true;
        break;
      }
      const bx = hf[out + 4]!;
      const by = hf[out + 5]!;
      const bz = hf[out + 6]!;
      const ey = hf[out + 9]!;
      const ez = hf[out + 10]!;
      boundsMinX = Math.min(boundsMinX, bx - ex);
      boundsMinY = Math.min(boundsMinY, by - ey);
      boundsMinZ = Math.min(boundsMinZ, bz - ez);
      boundsMaxX = Math.max(boundsMaxX, bx + ex);
      boundsMaxY = Math.max(boundsMaxY, by + ey);
      boundsMaxZ = Math.max(boundsMaxZ, bz + ez);
    }
    if (rootSentinel) {
      break;
    }
  }
  if (rootSentinel || !(boundsMinX <= boundsMaxX)) {
    boundsMinX = 1;
    boundsMinY = 1;
    boundsMinZ = 1;
    boundsMaxX = -1;
    boundsMaxY = -1;
    boundsMaxZ = -1;
  }

  const clF = directory.clusterLodFloats;
  for (let c = 0; c < clusterCount; c++) {
    const src = c * 6;
    const out = clusterLodBase + c * NANITE_CLUSTER_LOD_WORDS;
    hf[out] = clF[src]!;
    hf[out + 1] = clF[src + 1]!;
    hf[out + 2] = clF[src + 2]!;
    hf[out + 3] = clF[src + 3]!;
    hf[out + 4] = clF[src + 4]!;
    hw[out + 5] = clusterPage[c]!;
    hw[out + 6] = clusterTriCount[c]!;
  }

  const gArr = directory.groups;
  for (let g = 0; g < groupCount; g++) {
    hw[groupPageRangesBase + g * 2] = gArr[g * 6]!;
    hw[groupPageRangesBase + g * 2 + 1] = gArr[g * 6 + 1]!;
  }
  hw.set(directory.groupPageList, groupPageListBase);

  const pageReadyWordBase = residencyOffset;
  const groupReadyWordBase = pageReadyWordBase + pageReadyWords;
  const partCounterBase = groupReadyWordBase + groupReadyWords;
  const streamingLeafWordBase = partCounterBase + partCountersWords;
  const clusterSlotBase = streamingLeafWordBase + streamingLeafWords;

  rw.fill(0, residencyOffset, streamingLeafWordBase + streamingLeafWords);
  for (let p = 0; p < partCount; p++) {
    rw[partCounterBase + p] = partCounters[p]! >>> 0;
  }
  for (let c = 0; c < clusterCount; c++) {
    if (streamingLeaf[c] !== 0) {
      const w = streamingLeafWordBase + (c >>> 5);
      rw[w] = (rw[w]! | (1 << (c & 31))) >>> 0;
    }
  }
  rw.fill(0xffffffff, clusterSlotBase, clusterSlotBase + clusterCount);

  const rBase = resourceSlot * NANITE_RESOURCE_RECORD_WORDS;
  resW.set(
    [
      nodeCount,
      clusterCount,
      pageCount,
      levelCount,
      rootsWords,
      nodeBase,
      clusterLodBase,
      rootsBase,
      groupPageRangesBase,
      groupPageListBase,
      pageReadyWordBase,
      groupReadyWordBase,
      partCounterBase,
      streamingLeafWordBase,
      clusterSlotBase,
      0,
    ],
    rBase
  );
  resF[rBase + 16] = boundsMinX;
  resF[rBase + 17] = boundsMinY;
  resF[rBase + 18] = boundsMinZ;
  resF[rBase + 19] = boundsMaxX;
  resF[rBase + 20] = boundsMaxY;
  resF[rBase + 21] = boundsMaxZ;
  resW[rBase + 22] = 0;
  resW[rBase + 23] = 0;

  return { hasStopDescent };
}
