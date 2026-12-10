import { captureResourceFields } from '../data/ResourceRequest.js';
import { NATIVE_RESOURCE_MAXIMUM_CLUSTERS, NATIVE_STREAM_MAXIMUM_PAGES } from './NativeProfileLimits.js';

/** Versioned offline metadata, separate from meshopt geometry bytes. Hierarchy words retain UE binary16 error bits. */
export interface NativeLodCluster {
  readonly vertices: number;
  readonly triangles: number;
  readonly flags: number;
  readonly vertexBase: number;
  readonly indexBase: number;
}
/** Binary rows store vertices, triangles, flags, vertex base and index base as five u32 words. */
export type NativeLodClusterRows = readonly NativeLodCluster[] | Uint32Array;
export type NativeLodWords = readonly number[] | Uint32Array;
export const nativeLodClusterStride = 5;

/** Resource-local page identity, exact native content identity and stable small-BANK output addresses. */
export interface NativeLodPage<Rows extends NativeLodClusterRows = NativeLodClusterRows> {
  readonly sha256?: string;
  readonly byteLength: number;
  readonly dependencies: NativeLodWords;
  readonly vertexBase: number;
  readonly indexBase: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly clusters: Rows;
}
/** One complete coverage part. locations contains packed node*4+child identities. */
export interface NativeLodPart {
  readonly page: number;
  readonly firstCluster: number;
  readonly numClusters: number;
  readonly leafCounter: number;
  readonly locations: NativeLodWords;
}
/** Exact subset replaced in an existing parent part; this is not a transcode dependency. */
export interface NativeLodParent {
  readonly group: number;
  readonly part: number;
  readonly clusters: NativeLodWords;
}
/** All parts/pages of a group must become available together. Parent links form a DAG, not necessarily a tree. */
export interface NativeLodGroup {
  readonly pages: NativeLodWords;
  readonly parts: readonly NativeLodPart[];
  readonly parents: readonly NativeLodParent[];
}
/** Bounded static triangle profile:one root,<=64 pages/8192 clusters/32MiB logical output;no UV/skin/curve/voxel claim. */
export interface NativeLodDirectory<Rows extends NativeLodClusterRows = NativeLodClusterRows> {
  readonly format: 'native-lod-directory-v1' | 'native-lod-directory-v2';
  readonly engineCommit: string;
  readonly resource: string;
  readonly hierarchy: NativeLodWords;
  readonly roots: NativeLodWords;
  readonly rootReferences: NativeLodWords;
  readonly pageRanges: NativeLodWords;
  readonly pages: readonly NativeLodPage<Rows>[];
  readonly groups: readonly NativeLodGroup[];
  readonly vertexCount: number;
  readonly indexCount: number;
  /** v2: five original u32 words per cluster: LOD sphere vec4f bits, then LODError/EdgeLength binary16 pair. */
  readonly clusterLod?: NativeLodWords;
}

/** Count actual clusters in either admitted representation. */
export function nativeLodClusterCount(rows: NativeLodClusterRows): number {
  return rows instanceof Uint32Array ? rows.length / nativeLodClusterStride : rows.length;
}

/**
 * @private These helpers read unknown disk/protocol metadata only, never frame data.
 */
function _integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError('Invalid native LOD directory integer.');
  }
  return value;
}
/**
 * @private Capture one bounded numeric list at ingress; internal consumers use the admitted arrays directly.
 */
function _list(value: unknown, maxLength: number, maxValue = 0xffffffff): number[] {
  if (!Array.isArray(value) || value.length > maxLength) {
    throw new TypeError('Invalid native LOD directory list.');
  }
  const result: number[] = [];
  for (const x of value) {
    result.push(_integer(x, 0, maxValue));
  }
  return result;
}
/** Bounds for typed ranges are semantic. An unrestricted u32 list already has the required value domain. */
function _binaryList(value: unknown, maxLength: number, maxValue = 0xffffffff): Uint32Array {
  if (!(value instanceof Uint32Array) || value.length > maxLength) {
    throw new TypeError('Invalid binary native LOD directory list.');
  }
  if (maxValue !== 0xffffffff) {
    for (const word of value) {
      if (word > maxValue) {
        throw new TypeError('Invalid native LOD directory integer.');
      }
    }
  }
  return value;
}
/**
 * @private Read an array of metadata records under a fixed allocation bound.
 */
function _records(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new TypeError('Invalid native LOD directory records.');
  }
  return value;
}

/** Admit a versioned LOD sidecar once at disk/direct-port ingress.
 * @param value Decoded JSON metadata: hierarchy words, per-page identity/addresses and exact group/parent coverage.
 * @returns Captured numeric metadata; no vertices, normals or strip indices are decoded here.
 * @throws TypeError/RangeError for unsupported ABI/profile, inconsistent ownership, addresses or cyclic parent links.
 */
export function readNativeLodDirectory(value: unknown): NativeLodDirectory<readonly NativeLodCluster[]> {
  return _readDirectory(value, false) as NativeLodDirectory<readonly NativeLodCluster[]>;
}

/** Validate the same page totals, placements and graph constraints for a binary body at Resource ingress. */
export function validateNativeLodBinaryViews(value: NativeLodDirectory<Uint32Array>): void {
  _readDirectory(value, true);
}

function _readDirectory(value: unknown, binary: boolean): NativeLodDirectory {
  const list = binary ? _binaryList : _list;
  // Binary records are constructed by _bindDirectory; only their numeric payload is external.
  const bound = binary ? (value as NativeLodDirectory<Uint32Array>) : undefined;
  const d =
    bound ??
    captureResourceFields(
      value,
      new Set([
        'format',
        'engineCommit',
        'resource',
        'hierarchy',
        'roots',
        'rootReferences',
        'pageRanges',
        'pages',
        'groups',
        'vertexCount',
        'indexCount',
        'clusterLod',
      ]),
      'native LOD directory'
    );
  if (
    (d.format !== 'native-lod-directory-v1' && d.format !== 'native-lod-directory-v2') ||
    d.engineCommit !== '726c6b8ecaf688541ecab4dac2c4829a86afec84' ||
    typeof d.resource !== 'string' ||
    !/^mesh\d+$/.test(d.resource)
  ) {
    throw new TypeError('Unsupported native LOD directory version.');
  }
  const hierarchy = list(d.hierarchy, 30720);
  const roots = list(d.roots, 512, 511);
  const rootReferences = list(d.rootReferences, 8192);
  const pageRanges = list(d.pageRanges, 4096);
  const capturedPages: NativeLodPage[] = [];
  const pages = bound?.pages ?? capturedPages;
  let pageIndex = 0;
  const capturedGroups: NativeLodGroup[] = [];
  const groups = bound?.groups ?? capturedGroups;
  let groupIndex = 0;
  if (
    hierarchy.length === 0 ||
    hierarchy.length % 60 !== 0 ||
    roots.length === 0 ||
    rootReferences.length % 4 !== 0
  ) {
    throw new RangeError('Invalid native hierarchy extent.');
  }
  const nodes = hierarchy.length / 60;
  for (const root of roots) {
    if (root >= nodes) {
      throw new RangeError('Invalid native hierarchy root.');
    }
  }
  let vertexBase = 0;
  let indexBase = 0;
  let totalClusters = 0;
  for (const value of _records(d.pages, NATIVE_STREAM_MAXIMUM_PAGES)) {
    const p = binary
      ? (value as NativeLodPage<Uint32Array>)
      : captureResourceFields(
          value,
          new Set([
            'sha256',
            'byteLength',
            'dependencies',
            'vertexBase',
            'indexBase',
            'vertexCount',
            'triangleCount',
            'clusters',
          ]),
          'native LOD page'
        );
    const dependencies = list(p.dependencies, pageIndex, pageIndex - 1);
    if (p.vertexBase !== vertexBase || p.indexBase !== indexBase) {
      throw new TypeError('Invalid native page identity/placement.');
    }
    let vertices = 0;
    let triangles = 0;
    let clusters: NativeLodClusterRows;
    if (binary) {
      const clusterWords = _binaryList(p.clusters, 256 * nativeLodClusterStride);
      if (clusterWords.length % nativeLodClusterStride !== 0) {
        throw new RangeError('Invalid native cluster row extent.');
      }
      for (let i = 0; i < clusterWords.length; i += nativeLodClusterStride) {
        if (
          clusterWords[i + 3] !== vertexBase + vertices ||
          clusterWords[i + 4] !== indexBase + triangles * 3
        ) {
          throw new RangeError('Noncontiguous native cluster output.');
        }
        vertices += _integer(clusterWords[i], 1, 256);
        triangles += _integer(clusterWords[i + 1], 1, 128);
        _integer(clusterWords[i + 2], 0, 15);
      }
      clusters = clusterWords;
    } else {
      const captured: NativeLodCluster[] = [];
      for (const value of _records(p.clusters, 256)) {
        const c = captureResourceFields(
          value,
          new Set(['vertices', 'triangles', 'flags', 'vertexBase', 'indexBase']),
          'native LOD cluster'
        );
        if (c.vertexBase !== vertexBase + vertices || c.indexBase !== indexBase + triangles * 3) {
          throw new RangeError('Noncontiguous native cluster output.');
        }
        const count = _integer(c.vertices, 1, 256);
        const tris = _integer(c.triangles, 1, 128);
        captured.push({
          vertices: count,
          triangles: tris,
          flags: _integer(c.flags, 0, 15),
          vertexBase: c.vertexBase as number,
          indexBase: c.indexBase as number,
        });
        vertices += count;
        triangles += tris;
      }
      clusters = captured;
    }
    if (clusters.length === 0 || p.vertexCount !== vertices || p.triangleCount !== triangles) {
      throw new RangeError('Invalid native page output totals.');
    }
    const byteLength = _integer(p.byteLength, 24, 1048576);
    pageIndex++;
    if (!bound) {
      capturedPages.push({
        byteLength,
        dependencies,
        vertexBase,
        indexBase,
        vertexCount: vertices,
        triangleCount: triangles,
        clusters,
      });
    }
    vertexBase += vertices;
    indexBase += triangles * 3;
    totalClusters += nativeLodClusterCount(clusters);
  }
  if (
    pages.length === 0 ||
    totalClusters > NATIVE_RESOURCE_MAXIMUM_CLUSTERS ||
    d.vertexCount !== vertexBase ||
    d.indexCount !== indexBase ||
    vertexBase * 24 + indexBase * 4 > 32 * 1024 * 1024
  ) {
    throw new RangeError('Native LOD output budget exceeded.');
  }
  const owners = pages.map((p) => new Int32Array(nativeLodClusterCount(p.clusters)).fill(-1));
  const locations = new Int32Array(nodes * 4).fill(-1);
  for (const value of _records(d.groups, 512)) {
    const g = binary
      ? (value as NativeLodGroup)
      : captureResourceFields(value, new Set(['pages', 'parts', 'parents']), 'native LOD group');
    const needed = list(g.pages, pages.length, pages.length - 1);
    const boundGroup = bound?.groups[groupIndex];
    const capturedParts = boundGroup ? undefined : new Array<NativeLodPart>();
    const parts = boundGroup?.parts ?? capturedParts!;
    const parents = boundGroup ? undefined : new Array<NativeLodParent>();
    if (needed.length === 0 || (needed.length > 1 && new Set(needed).size !== needed.length)) {
      throw new RangeError('Empty/duplicate native coverage pages.');
    }
    for (const value of _records(g.parts, 32)) {
      const p = binary
        ? (value as NativeLodPart)
        : captureResourceFields(
            value,
            new Set(['page', 'firstCluster', 'numClusters', 'leafCounter', 'locations']),
            'native LOD part'
          );
      const page = _integer(p.page, 0, pages.length - 1);
      const pageClusters = nativeLodClusterCount(pages[page]!.clusters);
      const first = _integer(p.firstCluster, 0, pageClusters - 1);
      const count = _integer(p.numClusters, 1, 511);
      const locs = list(p.locations, nodes * 4, nodes * 4 - 1);
      if (!needed.includes(page) || first + count > pageClusters || locs.length === 0) {
        throw new RangeError('Invalid native coverage part.');
      }
      for (let c = first; c < first + count; c++) {
        if (owners[page]![c] !== -1) {
          throw new RangeError('Overlapping native group ownership.');
        }
        owners[page]![c] = groupIndex;
      }
      for (const loc of locs) {
        const node = loc >>> 2;
        const child = loc & 3;
        const size = (hierarchy[node * 60 + 48 + child * 3 + 1]! >>> 16) & 511;
        if (locations[loc] !== -1 || size !== count || hierarchy[node * 60 + 48 + child * 3] === 0xffffffff) {
          throw new RangeError('Inconsistent native hierarchy part.');
        }
        locations[loc] = groupIndex;
      }
      const leafCounter = _integer(p.leafCounter, 0, 255);
      capturedParts?.push({
        page,
        firstCluster: first,
        numClusters: count,
        leafCounter,
        locations: locs,
      });
    }
    if (parts.length === 0 || needed.some((page) => !parts.some((p) => p.page === page))) {
      throw new RangeError('Incomplete native coverage group.');
    }
    for (const value of _records(g.parents, 512)) {
      const p = binary
        ? (value as NativeLodParent)
        : captureResourceFields(value, new Set(['group', 'part', 'clusters']), 'native LOD parent');
      const group = _integer(p.group, 0, 511);
      const part = _integer(p.part, 0, 31);
      const clusters = list(p.clusters, 256, 255);
      parents?.push({ group, part, clusters });
    }
    if (parents) {
      capturedGroups.push({ pages: needed, parts, parents });
    }
    groupIndex++;
  }
  for (const owner of owners) {
    for (const value of owner) {
      if (value === -1) {
        throw new RangeError('Unowned native cluster.');
      }
    }
  }
  // Bounded parent cluster IDs (0..255) reuse one visitation table instead of allocating per-parent Sets.
  const seenParentCluster = new Uint32Array(256);
  let visit = 0;
  for (const group of groups) {
    for (const parent of group.parents) {
      const part = groups[parent.group]?.parts[parent.part];
      if (part === undefined || parent.clusters.length === 0) {
        throw new RangeError('Invalid native parent cluster subset.');
      }
      visit++;
      const end = part.firstCluster + part.numClusters;
      for (let i = 0; i < parent.clusters.length; i++) {
        const cluster = parent.clusters[i]!;
        if (cluster < part.firstCluster || cluster >= end || seenParentCluster[cluster] === visit) {
          throw new RangeError('Invalid native parent cluster subset.');
        }
        seenParentCluster[cluster] = visit;
      }
    }
  }
  const state = new Uint8Array(groups.length);
  /**
   * @private Walk each parent edge once; gray re-entry proves a cycle and every completed node becomes black.
   */
  function _visit(group: number): void {
    if (state[group] === 1) {
      throw new RangeError('Native coverage parent cycle.');
    }
    if (state[group] === 2) {
      return;
    }
    state[group] = 1;
    for (const parent of groups[group]!.parents) {
      _visit(parent.group);
    }
    state[group] = 2;
  }
  for (let i = 0; i < groups.length; i++) {
    _visit(i);
  }
  for (let i = 0; i < rootReferences.length; i += 4) {
    const node = rootReferences[i]!;
    const child = rootReferences[i + 1]!;
    const page = rootReferences[i + 2]!;
    const cluster = rootReferences[i + 3]!;
    if (
      node >= nodes ||
      child > 3 ||
      page !== 0 ||
      cluster >= nativeLodClusterCount(pages[0]!.clusters) ||
      !groups[locations[node * 4 + child]!]!.parts.some(
        (p) => p.page === 0 && p.firstCluster === cluster && p.locations.includes(node * 4 + child)
      )
    ) {
      throw new RangeError('Invalid canonical native root reference.');
    }
  }
  let clusterLod: NativeLodWords | undefined;
  if (d.format === 'native-lod-directory-v2') {
    clusterLod = list(d.clusterLod, NATIVE_RESOURCE_MAXIMUM_CLUSTERS * 5);
    if (clusterLod.length !== totalClusters * 5) {
      throw new RangeError('Incomplete native cluster LOD metadata.');
    }
    const words = clusterLod instanceof Uint32Array ? clusterLod : new Uint32Array(clusterLod);
    const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
    const hwords = hierarchy instanceof Uint32Array ? hierarchy : new Uint32Array(hierarchy);
    const hfloats = new Float32Array(hwords.buffer, hwords.byteOffset, hwords.length);
    const children: number[][] = Array.from({ length: nodes }, () => []);
    for (let c = 0; c < totalClusters; c++) {
      for (let a = 0; a < 4; a++) {
        if (!Number.isFinite(floats[c * 5 + a]) || (a === 3 && floats[c * 5 + a]! < 0)) {
          throw new RangeError('Invalid native cluster LOD sphere.');
        }
      }
      _errorHalf(words[c * 5 + 4]! & 65535);
    }
    for (let node = 0; node < nodes; node++) {
      for (let child = 0; child < 4; child++) {
        const base = node * 60;
        const range = hierarchy[base + 48 + child * 3]!;
        const packed = hierarchy[base + 48 + child * 3 + 1]!;
        const count = (packed >>> 16) & 511;
        if (range !== 0xffffffff && range === 0 && count === 0) {
          continue;
        }
        if (range !== 0xffffffff && locations[node * 4 + child] === -1) {
          throw new RangeError('Enabled native leaf has no complete group part.');
        }
        if ((packed & 65535) !== 65535) {
          throw new RangeError('Native LOD assembly transforms are outside this static profile.');
        }
        for (let a = 0; a < 4; a++) {
          if (
            !Number.isFinite(hfloats[base + child * 4 + a]) ||
            (a === 3 && hfloats[base + child * 4 + a]! < 0)
          ) {
            throw new RangeError('Invalid native hierarchy LOD sphere.');
          }
        }
        const errors = hierarchy[base + 16 + child * 4 + 3]!;
        _errorHalf(errors & 65535);
        _errorHalf(errors >>> 16);
        if (range === 0xffffffff) {
          const link = hierarchy[base + 32 + child * 4 + 3]!;
          if (link >= nodes) {
            throw new RangeError('Native hierarchy child is out of range.');
          }
          children[node]!.push(link);
        }
      }
    }
    const visited = new Uint8Array(nodes);
    /**
     * @private Validate every internal node once; gray re-entry is a native traversal cycle.
     */
    function _node(node: number): void {
      if (visited[node] === 1) {
        throw new RangeError('Native hierarchy cycle.');
      }
      if (visited[node] === 2) {
        return;
      }
      visited[node] = 1;
      for (const child of children[node]!) {
        _node(child);
      }
      visited[node] = 2;
    }
    for (const root of roots) {
      _node(root);
    }
  } else if (d.clusterLod !== undefined) {
    throw new TypeError('v1 cannot carry v2 cluster LOD fields.');
  }
  return (
    bound ?? {
      format: d.format,
      engineCommit: d.engineCommit,
      resource: d.resource,
      hierarchy,
      roots,
      rootReferences,
      pageRanges,
      pages,
      groups,
      vertexCount: vertexBase,
      indexCount: indexBase,
      ...(clusterLod === undefined ? {} : { clusterLod }),
    }
  );
}
/**
 * @private Native binary16 errors may have the streaming sign or an infinite root sentinel, never NaN.
 */
function _errorHalf(word: number): void {
  if ((word & 0x7c00) === 0x7c00 && (word & 1023) !== 0) {
    throw new RangeError('NaN native LOD error.');
  }
}
