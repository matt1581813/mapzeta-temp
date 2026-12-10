import { nativeLodClusterStride, validateNativeLodBinaryViews } from './NativeLodDirectory.js';
import type {
  NativeLodCluster,
  NativeLodDirectory,
  NativeLodGroup,
  NativeLodPage,
  NativeLodParent,
  NativeLodPart,
} from './NativeLodDirectory.js';
import { NATIVE_RESOURCE_MAXIMUM_CLUSTERS, NATIVE_STREAM_MAXIMUM_PAGES } from './NativeProfileLimits.js';

const magic = 0x444c5a4d; // MZLD, little-endian.
const version = 1;
const headerWords = 24;
const pageStride = 17;
const groupStride = 6;
const partStride = 6;
const parentStride = 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const hexBytes = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/**
 * Detect the packed container after the existing bounded meshopt decode and content verification.
 * Legacy JSON sidecars use their original reader.
 */
export function isNativeLodBinaryDirectory(bytes: ArrayBuffer): boolean {
  return bytes.byteLength >= 4 && new DataView(bytes).getUint32(0, true) === magic;
}

/** Decode and validate every external layout relationship inside Resource before transferring ownership. */
export function readNativeLodBinaryDirectory(bytes: ArrayBuffer): NativeLodDirectory<Uint32Array> {
  const directory = _bindDirectory(bytes, true);
  validateNativeLodBinaryViews(directory);
  return directory;
}

/**
 * Bind the verified buffer received on the dedicated Resource result port.
 * Scene gets the original backing; record spans were checked by its previous owner.
 */
export function adoptNativeLodBinaryDirectory(bytes: ArrayBuffer): NativeLodDirectory<Uint32Array> {
  return _bindDirectory(bytes, false);
}

/** Serialize the already admitted v2 static profile using the original raw sphere and error bits. */
export function encodeNativeLodBinaryDirectory(
  directory: NativeLodDirectory<readonly NativeLodCluster[]>
): ArrayBuffer {
  if (directory.format !== 'native-lod-directory-v2' || directory.clusterLod === undefined) {
    throw new TypeError('Binary native LOD directories require the v2 LOD profile.');
  }
  const name = encoder.encode(directory.resource);
  const pageWords: number[] = [];
  const clusterWords: number[] = [];
  const groupWords: number[] = [];
  const partWords: number[] = [];
  const parentWords: number[] = [];
  const links: number[] = [];
  const appendLinks = (values: ArrayLike<number>) => {
    const start = links.length;
    for (let i = 0; i < values.length; i++) {
      links.push(values[i]!);
    }
    return start;
  };
  for (const page of directory.pages) {
    pageWords.push(
      page.byteLength,
      page.vertexBase,
      page.indexBase,
      page.vertexCount,
      page.triangleCount,
      appendLinks(page.dependencies),
      page.dependencies.length,
      clusterWords.length / nativeLodClusterStride,
      page.clusters.length
    );
    // Reserved words keep the v2 page table offsets stable.
    pageWords.push(0, 0, 0, 0, 0, 0, 0, 0);
    for (const cluster of page.clusters) {
      clusterWords.push(
        cluster.vertices,
        cluster.triangles,
        cluster.flags,
        cluster.vertexBase,
        cluster.indexBase
      );
    }
  }
  for (const group of directory.groups) {
    groupWords.push(
      appendLinks(group.pages),
      group.pages.length,
      partWords.length / partStride,
      group.parts.length,
      parentWords.length / parentStride,
      group.parents.length
    );
    for (const part of group.parts) {
      partWords.push(
        part.page,
        part.firstCluster,
        part.numClusters,
        part.leafCounter,
        appendLinks(part.locations),
        part.locations.length
      );
    }
    for (const parent of group.parents) {
      parentWords.push(parent.group, parent.part, appendLinks(parent.clusters), parent.clusters.length);
    }
  }
  const sections = [
    directory.hierarchy,
    directory.roots,
    directory.rootReferences,
    directory.pageRanges,
    directory.clusterLod,
    pageWords,
    clusterWords,
    groupWords,
    partWords,
    parentWords,
    links,
  ];
  let offset = headerWords + Math.ceil(name.length / 4);
  const words = new Uint32Array(offset + sections.reduce((size, section) => size + section.length, 0));
  words.set([magic, version, words.length, directory.vertexCount, directory.indexCount, name.length]);
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i]!;
    words[6 + i] = section.length;
    words.set(section, offset);
    offset += section.length;
  }
  for (let i = 0; i < 20; i += 4) {
    words[17 + i / 4] = Number.parseInt(directory.engineCommit.slice(i * 2, i * 2 + 8), 16);
  }
  new Uint8Array(words.buffer, headerWords * 4, name.length).set(name);
  return words.buffer;
}

/** All record offsets are section-local indices, keeping views independent of CPU/GPU physical storage addresses. */
function _bindDirectory(bytes: ArrayBuffer, verifySpans: boolean): NativeLodDirectory<Uint32Array> {
  if (bytes.byteLength < headerWords * 4 || bytes.byteLength > 1048576 || bytes.byteLength % 4 !== 0) {
    throw new RangeError('Invalid binary native LOD directory extent.');
  }
  const words = new Uint32Array(bytes);
  const nameBytes = words[5]!;
  if (words[0] !== magic || words[1] !== version || words[2] !== words.length || nameBytes === 0) {
    throw new RangeError('Invalid binary native LOD directory header.');
  }
  let offset = headerWords + Math.ceil(nameBytes / 4);
  const sections: Uint32Array[] = [];
  for (let i = 6; i <= 16; i++) {
    const end = offset + words[i]!;
    if (end > words.length) {
      throw new RangeError('Binary native LOD section is out of range.');
    }
    sections.push(words.subarray(offset, end));
    offset = end;
  }
  if (offset !== words.length) {
    throw new RangeError('Unexpected trailing binary native LOD data.');
  }
  const hierarchy = sections[0]!;
  const roots = sections[1]!;
  const rootReferences = sections[2]!;
  const pageRanges = sections[3]!;
  const clusterLod = sections[4]!;
  const pageWords = sections[5]!;
  const clusterWords = sections[6]!;
  const groupWords = sections[7]!;
  const partWords = sections[8]!;
  const parentWords = sections[9]!;
  const links = sections[10]!;
  const pageCount = pageWords.length / pageStride;
  const groupCount = groupWords.length / groupStride;
  if (
    !Number.isInteger(pageCount) ||
    pageCount < 1 ||
    pageCount > NATIVE_STREAM_MAXIMUM_PAGES ||
    !Number.isInteger(groupCount) ||
    groupCount < 1 ||
    groupCount > 512 ||
    clusterWords.length % nativeLodClusterStride !== 0 ||
    clusterWords.length > NATIVE_RESOURCE_MAXIMUM_CLUSTERS * nativeLodClusterStride ||
    partWords.length % partStride !== 0 ||
    parentWords.length % parentStride !== 0
  ) {
    throw new RangeError('Invalid binary native LOD record counts.');
  }
  const pages: NativeLodPage<Uint32Array>[] = new Array(pageCount);
  const groups: NativeLodGroup[] = new Array(groupCount);
  let nextCluster = 0;
  let nextPart = 0;
  let nextParent = 0;
  let nextLink = 0;
  const takeLinks = (start: number, length: number) => {
    if (verifySpans && start !== nextLink) {
      throw new RangeError('Noncontiguous binary native LOD links.');
    }
    nextLink = start + length;
    return _span(links, start, length, verifySpans);
  };
  for (let page = 0; page < pageCount; page++) {
    const base = page * pageStride;
    const clusterStart = pageWords[base + 7]! * nativeLodClusterStride;
    const clusterLength = pageWords[base + 8]! * nativeLodClusterStride;
    if (verifySpans && clusterStart !== nextCluster) {
      throw new RangeError('Noncontiguous binary native LOD clusters.');
    }
    nextCluster = clusterStart + clusterLength;
    pages[page] = {
      byteLength: pageWords[base]!,
      vertexBase: pageWords[base + 1]!,
      indexBase: pageWords[base + 2]!,
      vertexCount: pageWords[base + 3]!,
      triangleCount: pageWords[base + 4]!,
      dependencies: takeLinks(pageWords[base + 5]!, pageWords[base + 6]!),
      clusters: _span(clusterWords, clusterStart, clusterLength, verifySpans),
    };
  }
  for (let group = 0; group < groupCount; group++) {
    const base = group * groupStride;
    const parts: NativeLodPart[] = [];
    const parents: NativeLodParent[] = [];
    const groupPages = takeLinks(groupWords[base]!, groupWords[base + 1]!);
    const partStart = groupWords[base + 2]! * partStride;
    const parentStart = groupWords[base + 4]! * parentStride;
    if (verifySpans && (partStart !== nextPart || parentStart !== nextParent)) {
      throw new RangeError('Noncontiguous binary native LOD group records.');
    }
    const partRange = _span(partWords, partStart, groupWords[base + 3]! * partStride, verifySpans);
    const parentRange = _span(parentWords, parentStart, groupWords[base + 5]! * parentStride, verifySpans);
    nextPart = partStart + partRange.length;
    nextParent = parentStart + parentRange.length;
    if (verifySpans && (partRange.length > 32 * partStride || parentRange.length > 512 * parentStride)) {
      throw new RangeError('Binary native LOD group exceeds the part or parent limit.');
    }
    for (let i = 0; i < partRange.length; i += partStride) {
      parts.push({
        page: partRange[i]!,
        firstCluster: partRange[i + 1]!,
        numClusters: partRange[i + 2]!,
        leafCounter: partRange[i + 3]!,
        locations: takeLinks(partRange[i + 4]!, partRange[i + 5]!),
      });
    }
    for (let i = 0; i < parentRange.length; i += parentStride) {
      parents.push({
        group: parentRange[i]!,
        part: parentRange[i + 1]!,
        clusters: takeLinks(parentRange[i + 2]!, parentRange[i + 3]!),
      });
    }
    groups[group] = { pages: groupPages, parts, parents };
  }
  if (
    verifySpans &&
    (nextCluster !== clusterWords.length ||
      nextPart !== partWords.length ||
      nextParent !== parentWords.length ||
      nextLink !== links.length)
  ) {
    throw new RangeError('Unused binary native LOD records.');
  }
  return {
    format: 'native-lod-directory-v2',
    engineCommit: _hex(words, 17, 5),
    resource: decoder.decode(new Uint8Array(bytes, headerWords * 4, nameBytes)),
    hierarchy,
    roots,
    rootReferences,
    pageRanges,
    pages,
    groups,
    vertexCount: words[3]!,
    indexCount: words[4]!,
    clusterLod,
  };
}

/** Typed-array subarray clamps invalid ends; reject those on Resource ingest before they lose that distinction. */
function _span(words: Uint32Array, start: number, length: number, verify: boolean): Uint32Array {
  if (verify && start + length > words.length) {
    throw new RangeError('Binary native LOD record span is out of range.');
  }
  return words.subarray(start, start + length);
}

function _hex(words: Uint32Array, start: number, count: number): string {
  let text = '';
  for (let i = 0; i < count; i++) {
    const word = words[start + i]!;
    text +=
      hexBytes[word >>> 24]! +
      hexBytes[(word >>> 16) & 255]! +
      hexBytes[(word >>> 8) & 255]! +
      hexBytes[word & 255]!;
  }
  return text;
}
