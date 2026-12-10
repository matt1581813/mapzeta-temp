import type { NativeLodPage } from '../../../../shared/nanite/NativeLodDirectory.js';
import {
  NATIVE_RESOURCE_MAXIMUM_CLUSTERS,
  NATIVE_STREAM_MAXIMUM_PAGES,
} from '../../../../shared/nanite/NativeProfileLimits.js';

/** Compact Resource-owned directory summary retained after full binary validation. */
export interface ResidentLodDirectory {
  readonly resource: string;
  readonly pages: readonly NativeLodPage<Uint32Array>[];
  readonly vertexCount: number;
  readonly indexCount: number;
}

const admitted = new WeakMap<ArrayBuffer, ResidentLodDirectory>();

/**
 * Synchronous Resource-worker flat validator that enforces all binary LOD directory invariants
 * without materializing intermediate group/part/parent object graphs. The fixed-size workspace
 * never escapes a call; returned page views borrow only the caller's immutable directory bytes.
 */
function createFlatResidentReader(
  maxPages: number,
  maxClusters: number
): (bytes: ArrayBuffer) => ResidentLodDirectory {
  const groupLimit = 512;
  const slotsPerNode = 4;
  const noRange = 0xffffffff;
  const owner = new Uint8Array(maxClusters);
  const locationPart = new Uint32Array(groupLimit * slotsPerNode);
  const neededPage = new Uint16Array(maxPages);
  const coveredPage = new Uint16Array(maxPages);
  const subsetStamp = new Uint32Array(256);
  const visit = new Uint8Array(groupLimit);
  const decoder = new TextDecoder('utf-8', { fatal: true });

  function integerError(): never {
    throw new TypeError('Invalid native LOD directory integer.');
  }

  function listLimit(length: number, maximum: number): void {
    if (length > maximum) {
      throw new TypeError('Invalid binary native LOD directory list.');
    }
  }

  function listValues(words: Uint32Array, start: number, length: number, maximum: number): void {
    for (let i = start, stop = start + length; i < stop; i++) {
      if (words[i]! > maximum) {
        integerError();
      }
    }
  }

  function linkEnd(expected: number, start: number, length: number, limit: number): number {
    if (start !== expected) {
      throw new RangeError('Noncontiguous binary native LOD links.');
    }
    const end = start + length;
    if (end > limit) {
      throw new RangeError('Binary native LOD record span is out of range.');
    }
    return end;
  }

  function resourceName(words: Uint32Array, bytes: ArrayBuffer, length: number): string | undefined {
    // Ordinary binary resources are ASCII (`mesh<digits>`). TextDecoder handles BOM, fatal UTF-8,
    // and the full formal regex for every other spelling while preserving error precedence.
    if (length > 4 && words[24] === 0x6873656d) {
      let i = 4;
      for (; i < length; i++) {
        const digit = (words[24 + (i >>> 2)]! >>> ((i & 3) * 8)) & 255;
        if (digit < 48 || digit > 57) {
          break;
        }
      }
      if (i === length) {
        return decoder.decode(new Uint8Array(bytes, 96, length));
      }
    }
    const decoded = decoder.decode(new Uint8Array(bytes, 96, length));
    return /^mesh\d+$/u.test(decoded) ? decoded : undefined;
  }

  function checkSphere(words: Uint32Array, offset: number, message: string): void {
    for (let axis = 0; axis < 4; axis++) {
      const bits = words[offset + axis]!;
      // Radius may be -0, matching Float32Array's value < 0 check.
      if ((bits & 0x7f800000) === 0x7f800000 || (axis === 3 && bits > 0x80000000)) {
        throw new RangeError(message);
      }
    }
  }

  function checkHalf(value: number): void {
    if ((value & 0x7c00) === 0x7c00 && (value & 0x03ff) !== 0) {
      throw new RangeError('NaN native LOD error.');
    }
  }

  function visitGroup(words: Uint32Array, groups: number, parents: number, id: number): void {
    if (visit[id] === 2) {
      return;
    }
    if (visit[id] === 1) {
      throw new RangeError('Native coverage parent cycle.');
    }
    visit[id] = 1;
    const g = groups + id * 6;
    const begin = parents + words[g + 4]! * 4;
    for (let i = begin, end = begin + words[g + 5]! * 4; i < end; i += 4) {
      visitGroup(words, groups, parents, words[i]!);
    }
    visit[id] = 2;
  }

  function visitNode(words: Uint32Array, hierarchy: number, id: number): void {
    if (visit[id] === 2) {
      return;
    }
    if (visit[id] === 1) {
      throw new RangeError('Native hierarchy cycle.');
    }
    visit[id] = 1;
    const base = hierarchy + id * 60;
    for (let child = 0; child < 4; child++) {
      if (words[base + 48 + child * 3] === noRange) {
        visitNode(words, hierarchy, words[base + 35 + child * 4]!);
      }
    }
    visit[id] = 2;
  }

  return function readFlatResidentDirectory(bytes: ArrayBuffer): ResidentLodDirectory {
    if (bytes.byteLength < 96 || bytes.byteLength > 1048576 || bytes.byteLength % 4 !== 0) {
      throw new RangeError('Invalid binary native LOD directory extent.');
    }
    const w = new Uint32Array(bytes);
    if (w[0] !== 0x444c5a4d || w[1] !== 1 || w[2] !== w.length || w[5] === 0) {
      throw new RangeError('Invalid binary native LOD directory header.');
    }
    const hierarchy = 24 + Math.ceil(w[5]! / 4);
    const roots = hierarchy + w[6]!;
    const references = roots + w[7]!;
    const ranges = references + w[8]!;
    const lod = ranges + w[9]!;
    const pageWords = lod + w[10]!;
    const clusterWords = pageWords + w[11]!;
    const groupWords = clusterWords + w[12]!;
    const partWords = groupWords + w[13]!;
    const parentWords = partWords + w[14]!;
    const links = parentWords + w[15]!;
    const end = links + w[16]!;
    if (end > w.length) {
      throw new RangeError('Binary native LOD section is out of range.');
    }
    if (end !== w.length) {
      throw new RangeError('Unexpected trailing binary native LOD data.');
    }
    const pageCount = w[11]! / 17;
    const groupCount = w[13]! / 6;
    if (
      !Number.isInteger(pageCount) ||
      pageCount < 1 ||
      pageCount > maxPages ||
      !Number.isInteger(groupCount) ||
      groupCount < 1 ||
      groupCount > groupLimit ||
      w[12]! % 5 !== 0 ||
      w[12]! > maxClusters * 5 ||
      w[14]! % 6 !== 0 ||
      w[15]! % 4 !== 0
    ) {
      throw new RangeError('Invalid binary native LOD record counts.');
    }

    // Preserve _bindDirectory's whole-input span precedence before semantic checks.
    let nextLink = 0;
    let nextCluster = 0;
    let nextPart = 0;
    let nextParent = 0;
    for (let p = pageWords; p < clusterWords; p += 17) {
      if (w[p + 7] !== nextCluster) {
        throw new RangeError('Noncontiguous binary native LOD clusters.');
      }
      nextCluster += w[p + 8]!;
      nextLink = linkEnd(nextLink, w[p + 5]!, w[p + 6]!, w[16]!);
      if (nextCluster * 5 > w[12]!) {
        throw new RangeError('Binary native LOD record span is out of range.');
      }
    }
    for (let g = groupWords; g < partWords; g += 6) {
      nextLink = linkEnd(nextLink, w[g]!, w[g + 1]!, w[16]!);
      if (w[g + 2] !== nextPart || w[g + 4] !== nextParent) {
        throw new RangeError('Noncontiguous binary native LOD group records.');
      }
      const p0 = partWords + nextPart * 6;
      const a0 = parentWords + nextParent * 4;
      nextPart += w[g + 3]!;
      nextParent += w[g + 5]!;
      if (nextPart * 6 > w[14]! || nextParent * 4 > w[15]!) {
        throw new RangeError('Binary native LOD record span is out of range.');
      }
      if (w[g + 3]! > 32 || w[g + 5]! > 512) {
        throw new RangeError('Binary native LOD group exceeds the part or parent limit.');
      }
      for (let p = p0, stop = partWords + nextPart * 6; p < stop; p += 6) {
        nextLink = linkEnd(nextLink, w[p + 4]!, w[p + 5]!, w[16]!);
      }
      for (let a = a0, stop = parentWords + nextParent * 4; a < stop; a += 4) {
        nextLink = linkEnd(nextLink, w[a + 2]!, w[a + 3]!, w[16]!);
      }
    }
    if (
      nextCluster * 5 !== w[12] ||
      nextPart * 6 !== w[14] ||
      nextParent * 4 !== w[15] ||
      nextLink !== w[16]
    ) {
      throw new RangeError('Unused binary native LOD records.');
    }

    // Decode resource name even when commit metadata is unsupported to match formal error precedence.
    const resource = resourceName(w, bytes, w[5]!);
    if (
      resource === undefined ||
      w[17] !== 0x726c6b8e ||
      w[18] !== 0xcaf68854 ||
      w[19] !== 0x1ecab4da ||
      w[20] !== 0xc2c4829a ||
      w[21] !== 0x86afec84
    ) {
      throw new TypeError('Unsupported native LOD directory version.');
    }

    listLimit(w[6]!, 30720);
    listLimit(w[7]!, 512);
    listValues(w, roots, w[7]!, 511);
    listLimit(w[8]!, 8192);
    listLimit(w[9]!, 4096);
    if (!w[6] || w[6]! % 60 !== 0 || !w[7] || w[8]! % 4 !== 0) {
      throw new RangeError('Invalid native hierarchy extent.');
    }
    const nodes = w[6]! / 60;
    for (let i = roots; i < references; i++) {
      if (w[i]! >= nodes) {
        throw new RangeError('Invalid native hierarchy root.');
      }
    }

    const pages = new Array<NativeLodPage<Uint32Array>>(pageCount);
    let vertexBase = 0;
    let indexBase = 0;
    for (let id = 0; id < pageCount; id++) {
      const p = pageWords + id * 17;
      const dep = links + w[p + 5]!;
      const depCount = w[p + 6]!;
      listLimit(depCount, id);
      listValues(w, dep, depCount, id - 1);
      if (w[p + 1] !== vertexBase || w[p + 2] !== indexBase) {
        throw new TypeError('Invalid native page identity/placement.');
      }
      const count = w[p + 8]!;
      const first = clusterWords + w[p + 7]! * 5;
      const stop = first + count * 5;
      listLimit(count, 256);
      let vertices = 0;
      let triangles = 0;
      for (let c = first; c < stop; c += 5) {
        if (w[c + 3] !== vertexBase + vertices || w[c + 4] !== indexBase + triangles * 3) {
          throw new RangeError('Noncontiguous native cluster output.');
        }
        if (w[c]! < 1 || w[c]! > 256 || w[c + 1]! < 1 || w[c + 1]! > 128 || w[c + 2]! > 15) {
          integerError();
        }
        vertices += w[c]!;
        triangles += w[c + 1]!;
      }
      if (!count || w[p + 3] !== vertices || w[p + 4] !== triangles) {
        throw new RangeError('Invalid native page output totals.');
      }
      if (w[p]! < 24 || w[p]! > 1048576) {
        integerError();
      }
      pages[id] = {
        byteLength: w[p]!,
        vertexBase,
        indexBase,
        vertexCount: vertices,
        triangleCount: triangles,
        dependencies: w.subarray(dep, dep + depCount),
        clusters: w.subarray(first, stop),
      };
      vertexBase += vertices;
      indexBase += triangles * 3;
    }
    if (w[3] !== vertexBase || w[4] !== indexBase || vertexBase * 24 + indexBase * 4 > 32 * 1024 * 1024) {
      throw new RangeError('Native LOD output budget exceeded.');
    }

    owner.fill(0, 0, nextCluster);
    locationPart.fill(0, 0, nodes * 4);
    neededPage.fill(0, 0, pageCount);
    coveredPage.fill(0, 0, pageCount);
    let ownedCount = 0;
    for (let group = 0; group < groupCount; group++) {
      const g = groupWords + group * 6;
      const tag = group + 1;
      const needed = links + w[g]!;
      const n = w[g + 1]!;
      listLimit(n, pageCount);
      listValues(w, needed, n, pageCount - 1);
      if (!n) {
        throw new RangeError('Empty/duplicate native coverage pages.');
      }
      for (let i = needed; i < needed + n; i++) {
        const page = w[i]!;
        if (neededPage[page] === tag) {
          throw new RangeError('Empty/duplicate native coverage pages.');
        }
        neededPage[page] = tag;
      }
      const firstPart = partWords + w[g + 2]! * 6;
      let covered = 0;
      for (let p = firstPart, stop = p + w[g + 3]! * 6; p < stop; p += 6) {
        const page = w[p]!;
        const first = w[p + 1]!;
        const count = w[p + 2]!;
        if (page >= pageCount) {
          integerError();
        }
        const pageBase = pageWords + page * 17;
        const pageClusters = w[pageBase + 8]!;
        if (first >= pageClusters || count < 1 || count > 511) {
          integerError();
        }
        const loc = links + w[p + 4]!;
        const locCount = w[p + 5]!;
        listLimit(locCount, nodes * 4);
        listValues(w, loc, locCount, nodes * 4 - 1);
        if (neededPage[page] !== tag || first + count > pageClusters || !locCount) {
          throw new RangeError('Invalid native coverage part.');
        }
        for (let c = w[pageBase + 7]! + first, limit = c + count; c < limit; c++) {
          if (owner[c]) {
            throw new RangeError('Overlapping native group ownership.');
          }
          owner[c] = 1;
        }
        ownedCount += count;
        for (let i = loc; i < loc + locCount; i++) {
          const slot = w[i]!;
          const field = hierarchy + (slot >>> 2) * 60 + 48 + (slot & 3) * 3;
          if (locationPart[slot] || ((w[field + 1]! >>> 16) & 511) !== count || w[field] === noRange) {
            throw new RangeError('Inconsistent native hierarchy part.');
          }
          locationPart[slot] = p;
        }
        if (w[p + 3]! > 255) {
          integerError();
        }
        if (coveredPage[page] !== tag) {
          coveredPage[page] = tag;
          covered++;
        }
      }
      if (covered !== n) {
        throw new RangeError('Incomplete native coverage group.');
      }
      const firstParent = parentWords + w[g + 4]! * 4;
      for (let a = firstParent, stop = a + w[g + 5]! * 4; a < stop; a += 4) {
        if (w[a]! > 511 || w[a + 1]! > 31) {
          integerError();
        }
        listLimit(w[a + 3]!, 256);
        listValues(w, links + w[a + 2]!, w[a + 3]!, 255);
      }
    }
    if (ownedCount !== nextCluster) {
      throw new RangeError('Unowned native cluster.');
    }

    subsetStamp.fill(0);
    for (let a = parentWords; a < links; a += 4) {
      const id = w[a]!;
      const part = w[a + 1]!;
      const g = groupWords + id * 6;
      if (id >= groupCount || part >= w[g + 3]! || !w[a + 3]) {
        throw new RangeError('Invalid native parent cluster subset.');
      }
      const p = partWords + (w[g + 2]! + part) * 6;
      const first = w[p + 1]!;
      const upper = first + w[p + 2]!;
      for (let i = links + w[a + 2]!, stop = i + w[a + 3]!; i < stop; i++) {
        const cluster = w[i]!;
        if (cluster < first || cluster >= upper || subsetStamp[cluster] === a) {
          throw new RangeError('Invalid native parent cluster subset.');
        }
        subsetStamp[cluster] = a;
      }
    }

    visit.fill(0, 0, groupCount);
    for (let g = 0; g < groupCount; g++) {
      visitGroup(w, groupWords, parentWords, g);
    }

    for (let i = references; i < ranges; i += 4) {
      const node = w[i]!;
      const child = w[i + 1]!;
      const page = w[i + 2]!;
      const cluster = w[i + 3]!;
      if (node >= nodes || child > 3 || page !== 0 || cluster >= w[pageWords + 8]!) {
        throw new RangeError('Invalid canonical native root reference.');
      }
      const p = locationPart[node * 4 + child]!;
      // Preserve formal V8 reader error on an absent canonical root group part.
      if (!p) {
        throw new TypeError("Cannot read properties of undefined (reading 'parts')");
      }
      if (w[p] !== 0 || w[p + 1] !== cluster) {
        throw new RangeError('Invalid canonical native root reference.');
      }
    }

    listLimit(w[10]!, maxClusters * 5);
    if (w[10] !== nextCluster * 5) {
      throw new RangeError('Incomplete native cluster LOD metadata.');
    }
    for (let c = lod; c < pageWords; c += 5) {
      checkSphere(w, c, 'Invalid native cluster LOD sphere.');
      checkHalf(w[c + 4]! & 65535);
    }

    for (let node = 0; node < nodes; node++) {
      const base = hierarchy + node * 60;
      for (let child = 0; child < 4; child++) {
        const slot = base + 48 + child * 3;
        const range = w[slot]!;
        const packed = w[slot + 1]!;
        if (range === 0 && ((packed >>> 16) & 511) === 0) {
          continue;
        }
        if (range !== noRange && !locationPart[node * 4 + child]) {
          throw new RangeError('Enabled native leaf has no complete group part.');
        }
        if ((packed & 65535) !== 65535) {
          throw new RangeError('Native LOD assembly transforms are outside this static profile.');
        }
        checkSphere(w, base + child * 4, 'Invalid native hierarchy LOD sphere.');
        const errors = w[base + 19 + child * 4]!;
        checkHalf(errors & 65535);
        checkHalf(errors >>> 16);
        if (range === noRange && w[base + 35 + child * 4]! >= nodes) {
          throw new RangeError('Native hierarchy child is out of range.');
        }
      }
    }

    visit.fill(0, 0, nodes);
    for (let i = roots; i < references; i++) {
      visitNode(w, hierarchy, w[i]!);
    }

    return { resource, pages, vertexCount: vertexBase, indexCount: indexBase };
  };
}

const readFlatResidentDirectory = createFlatResidentReader(
  NATIVE_STREAM_MAXIMUM_PAGES,
  NATIVE_RESOURCE_MAXIMUM_CLUSTERS
);

/** Resource-owned, immutable decoded bytes. A new backing or cache generation is admitted afresh. */
export function residentLodDirectory(bytes: ArrayBuffer): ResidentLodDirectory {
  const existing = admitted.get(bytes);
  if (existing !== undefined) {
    return existing;
  }
  const resident = readFlatResidentDirectory(bytes);
  admitted.set(bytes, resident);
  return resident;
}
