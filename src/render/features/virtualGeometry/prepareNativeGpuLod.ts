import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import type { NativeLodPreparedData } from './NativeLodState.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';

/** Packed ABI v1; offsets are u32 words, index arguments are uint32 indices, all sphere/error values are metres. */
export interface NativeGpuLodData {
  readonly words: Uint32Array;
  readonly nodes: number;
  readonly clusters: number;
  readonly pages: number;
  readonly levels: number;
  readonly roots: number;
  readonly readinessWords: number;
  readonly source: NativeLodPreparedData;
}

/** Pack already-admitted original Float64 LOD preparation for one GPU component, without recomputing its geometry. */
export function prepareNativeGpuLod(
  directory: NativeLodDirectory,
  source: NativeLodPreparedData,
  firstIndices: Uint32Array = source.indices,
  topology?: Uint32Array
): NativeGpuLodData {
  if (topology !== undefined) {
    const nodes = directory.hierarchy.length / 60;
    const clusters = source.triangles.length;
    if (
      topology[0] !== nodes ||
      topology[1] !== clusters ||
      topology[2] !== directory.pages.length ||
      topology[5] !== 16 ||
      topology[6] !== 16 + nodes * 64 ||
      topology[7] !== 16 + nodes * 64 + clusters * 12 ||
      topology[14] !==
        source.ready.length + source.groupsReady.length + source.partCounters.length + clusters ||
      topology.length <= 16 + nodes * 20 + clusters
    ) {
      throw new RangeError('Prepared GPU LOD topology differs from its admitted directory.');
    }
    return _bindNativeGpuLodTopology(topology, source, firstIndices);
  }
  const nodes = directory.hierarchy.length / 60;
  const clusters = source.triangles.length;
  const pages = directory.pages.length;
  const depths = new Int16Array(nodes).fill(-1);
  // The ingress reader already proves the reachable hierarchy is acyclic. Longest-path layers cover shared children.
  function _visit(node: number, depth: number): void {
    if (depth <= depths[node]!) {
      return;
    }
    depths[node] = depth;
    for (let child = 0; child < 4; child++) {
      if (directory.hierarchy[node * 60 + 48 + child * 3] === 0xffffffff) {
        _visit(directory.hierarchy[node * 60 + 32 + child * 4 + 3]!, depth + 1);
      }
    }
  }
  for (const root of directory.roots) {
    _visit(root, 0);
  }
  let levels = 0;
  let reachable = 0;
  for (const depth of depths) {
    levels = Math.max(levels, depth + 1);
    if (depth >= 0) {
      reachable++;
    }
  }
  const nodeOffset = 16;
  const clusterOffset = nodeOffset + nodes * 4 * 16;
  const levelOffset = clusterOffset + clusters * 12;
  const orderOffset = levelOffset + levels + 1;
  const rootsOffset = orderOffset + reachable;
  const groupPagesOffset = rootsOffset + directory.roots.length;
  const words = new Uint32Array(groupPagesOffset + directory.groups.length * 2);
  const floats = new Float32Array(words.buffer);
  const readyGroups = pages;
  const readyParts = readyGroups + directory.groups.length;
  const readyLeaves = readyParts + source.partCounters.length;
  words.set([
    nodes,
    clusters,
    pages,
    levels,
    directory.roots.length,
    nodeOffset,
    clusterOffset,
    levelOffset,
    orderOffset,
    rootsOffset,
    groupPagesOffset,
    readyGroups,
    readyParts,
    readyLeaves,
    readyLeaves + clusters,
    0, // The batch packing step writes the absolute page-request word here.
  ]);
  const high = [0, 0, 0, 0];
  const low = [0, 0, 0, 0];
  for (let loc = 0; loc < nodes * 4; loc++) {
    const out = nodeOffset + loc * 16;
    _sphere(source.nodeBounds, loc * 4, floats, out, high, low);
    floats[out + 7] = source.nodeMin[loc]!;
    floats[out + 8] = source.nodeMax[loc]!;
    const node = loc >>> 2;
    const child = loc & 3;
    const range = directory.hierarchy[node * 60 + 48 + child * 3]!;
    const count = (directory.hierarchy[node * 60 + 48 + child * 3 + 1]! >>> 16) & 511;
    if (range === 0xffffffff) {
      words[out + 9] = 1;
      words[out + 10] = directory.hierarchy[node * 60 + 32 + child * 4 + 3]!;
    } else if (range !== 0 || count !== 0) {
      const group = source.locationGroup[loc]!;
      const partIndex = source.locationPart[loc]!;
      const part = directory.groups[group]!.parts[partIndex - source.partBase[group]!]!;
      words[out + 9] = 2;
      words[out + 10] = source.pageClusterBase[part.page]! + part.firstCluster;
      words[out + 11] = part.numClusters;
      words[out + 12] = group;
      words[out + 13] = partIndex;
    }
  }
  let clusterPage = 0;
  for (let c = 0; c < clusters; c++) {
    while (c >= source.pageClusterBase[clusterPage + 1]!) {
      clusterPage++;
    }
    const out = clusterOffset + c * 12;
    _sphere(source.clusterBounds, c * 4, floats, out, high, low);
    floats[out + 7] = source.clusterError[c]!;
    words[out + 8] = firstIndices[c]!;
    words[out + 9] = source.triangles[c]! * 3;
    words[out + 10] = clusterPage;
  }
  let cursor = 0;
  for (let level = 0; level < levels; level++) {
    words[levelOffset + level] = cursor;
    for (let node = 0; node < nodes; node++) {
      if (depths[node] === level) {
        words[orderOffset + cursor++] = node;
      }
    }
  }
  words[levelOffset + levels] = cursor;
  words.set(directory.roots, rootsOffset);
  for (let group = 0; group < directory.groups.length; group++) {
    for (const page of directory.groups[group]!.pages) {
      const index = groupPagesOffset + group * 2 + (page >>> 5);
      words[index] = (words[index]! | (1 << (page & 31))) >>> 0;
    }
  }
  return {
    words,
    nodes,
    clusters,
    pages,
    levels,
    roots: directory.roots.length,
    readinessWords: readyLeaves + clusters,
    source,
  };
}

/**
 * Export the GPU hierarchy routing, cluster counts and dependency layers once.
 * Sphere high/low, errors and actual index bases are patched for each placement.
 */
export function bakeNativeGpuLodTopology(words: Uint32Array): Uint32Array {
  const nodes = words[0]! * 4;
  const clusters = words[1]!;
  const nodeOffset = words[5]!;
  const clusterOffset = words[6]!;
  const levelOffset = words[7]!;
  const tailOffset = 16 + nodes * 5 + clusters;
  const result = new Uint32Array(tailOffset + words.length - levelOffset);
  result.set(words.subarray(0, 16));
  for (let loc = 0; loc < nodes; loc++) {
    const route = nodeOffset + loc * 16 + 9;
    result.set(words.subarray(route, route + 5), 16 + loc * 5);
  }
  for (let c = 0; c < clusters; c++) {
    result[16 + nodes * 5 + c] = words[clusterOffset + c * 12 + 9]!;
  }
  result.set(words.subarray(levelOffset), tailOffset);
  return result;
}

/** Reassemble the unchanged GPU ABI and bind only placement-dependent words. */
function _bindNativeGpuLodTopology(
  topology: Uint32Array,
  source: NativeLodPreparedData,
  firstIndices: Uint32Array
): NativeGpuLodData {
  const nodes = topology[0]!;
  const clusters = topology[1]!;
  const nodeOffset = topology[5]!;
  const clusterOffset = topology[6]!;
  const levelOffset = topology[7]!;
  const clusterCountsOffset = 16 + nodes * 4 * 5;
  const tail = topology.subarray(clusterCountsOffset + clusters);
  const words = new Uint32Array(levelOffset + tail.length);
  words.set(topology.subarray(0, 16));
  const floats = new Float32Array(words.buffer);
  const high = [0, 0, 0, 0];
  const low = [0, 0, 0, 0];
  for (let loc = 0; loc < nodes * 4; loc++) {
    const out = nodeOffset + loc * 16;
    const route = 16 + loc * 5;
    _sphere(source.nodeBounds, loc * 4, floats, out, high, low);
    floats[out + 7] = source.nodeMin[loc]!;
    floats[out + 8] = source.nodeMax[loc]!;
    for (let i = 0; i < 5; i++) {
      words[out + 9 + i] = topology[route + i]!;
    }
  }
  let clusterPage = 0;
  for (let c = 0; c < clusters; c++) {
    while (c >= source.pageClusterBase[clusterPage + 1]!) {
      clusterPage++;
    }
    const out = clusterOffset + c * 12;
    _sphere(source.clusterBounds, c * 4, floats, out, high, low);
    floats[out + 7] = source.clusterError[c]!;
    words[out + 8] = firstIndices[c]!;
    words[out + 9] = topology[clusterCountsOffset + c]!;
    words[out + 10] = clusterPage;
  }
  words.set(tail, levelOffset);
  return {
    words,
    nodes,
    clusters,
    pages: topology[2]!,
    levels: topology[3]!,
    roots: topology[4]!,
    readinessWords: topology[14]!,
    source,
  };
}

/** Event-only readiness packing. Signed native leaf counters retain their original two's-complement interpretation. */
export function writeNativeGpuLodReadiness(data: NativeGpuLodData, output: Uint32Array): void {
  output.set(data.source.ready);
  output.set(data.source.groupsReady, data.words[11]);
  output.set(data.source.partCounters, data.words[12]);
  output.set(data.source.streamingLeaf, data.words[13]);
}

/** @private Keep the Cesium 65536 high/low split; never subtract large reconstructed f32 ECEF positions. */
function _sphere(
  source: Float64Array,
  offset: number,
  output: Float32Array,
  target: number,
  high: number[],
  low: number[]
): void {
  encodePositionHighLow(source[offset]!, source[offset + 1]!, source[offset + 2]!, high, low);
  output.set(high, target);
  output[target + 3] = source[offset + 3]!;
  output.set(low, target + 4);
}
