import type { NativeGeometryData } from '../../../shared/nanite/NativeGeometry.js';
/** Verified bulk bytes in resource-local dependency order. Page0 is the one root page admitted in this slice. */
export interface NativePageInput {
  readonly pageIndex: number;
  readonly bytes: ArrayBuffer;
  readonly dependencies: readonly number[];
}
interface Page {
  id: number;
  base: number;
  end: number;
  data: number;
  clusters: number;
  totalRefs: number;
  firstCluster: number;
  dependencies: readonly number[];
}
interface Cluster {
  page: Page;
  local: number;
  words: number[];
  disk: number[];
  vertexBase: number;
  references: number[];
}
/** Small retained address graph. No source bytes or transferred parameter buffer is retained here. */
export interface NativePageAddressMetadata {
  readonly vertexBase: number;
  readonly clusters: Uint32Array;
  readonly targets: Uint32Array;
  readonly positionPrecision: number;
  readonly normalPrecision: number;
}
/** Transfer storage for exactly one newly prepared page, plus its stable BANK placement. */
export interface NativePageInstallation extends NativeGeometryData {
  readonly pageIndex: number;
  readonly vertexBase: number;
  readonly indexBase: number;
}

/** Prepare one native page, reading only previously retained address metadata for cross-page references.
 * @param input Newly decoded bulk and native dependency identities.
 * @param dependencies Previously prepared graphs, not raw ancestor bytes or GPU objects.
 * @param vertexBase Stable admitted BANK base vertex.
 * @param indexBase Stable BANK first index.
 * @returns Transferable new-page installation and a separate retained graph surviving transfer detachment.
 * @throws RangeError for native/profile/range/reference errors, including missing dependencies.
 */
export function readNativePageInstallation(
  input: NativePageInput,
  dependencies: ReadonlyMap<number, NativePageAddressMetadata>,
  vertexBase: number,
  indexBase: number
): { data: NativePageInstallation; metadata: NativePageAddressMetadata } {
  const result = _readPages([input], 'all', vertexBase, indexBase, dependencies);
  return {
    data: { ...result.data, pageIndex: input.pageIndex, vertexBase, indexBase },
    metadata: result.metadata,
  };
}

/** Build the installation metadata and resolve vertex-address dependencies without decoding geometry on CPU.
 * UE sources: NaniteFixupChunk.h and NaniteTranscode.usf, commit726c6b8ecaf688541ecab4dac2c4829a86afec84.
 * 修改信息：Codex，2026-11-13。根cut同时要求ROOT_GROUP与ROOT_LEAF，避免发布未完整跨页组。
 * @param inputs Integrity-checked pages in dependency order, root first.
 * @param cut Fixed native ROOT_LEAF or FULL_LEAF selection, not an inferred/dynamic LOD cut.
 * @returns Original bytes plus offsets, native strip parameters and flattened reference addresses for two GPU phases.
 * @throws RangeError for invalid native ranges/profile/reference graph or excessive output storage.
 */
export function readNativeGeometryPages(
  inputs: readonly NativePageInput[],
  cut: 'root' | 'full'
): NativeGeometryData {
  return _readPages(inputs, cut, 0, 0).data;
}
/**
 * @private Shared native metadata/reference parser for closures and incremental pages; no geometry decoding on CPU.
 */
function _readPages(
  inputs: readonly NativePageInput[],
  cut: 'root' | 'full' | 'all',
  outputVertexBase: number,
  outputIndexBase: number,
  dependencies?: ReadonlyMap<number, NativePageAddressMetadata>
): { data: NativeGeometryData; metadata: NativePageAddressMetadata } {
  const total = inputs.reduce((n, x) => n + Math.ceil(x.bytes.byteLength / 4) * 4, 0);
  const source = new ArrayBuffer(total);
  const bytes = new Uint8Array(source);
  const view = new DataView(source);
  const pages = new Map<number, Page>();
  const clusters: Cluster[] = [];
  let base = 0;
  let vertexCount = 0;
  let triangleCount = 0;
  let referenceCount = 0;
  let precision: number | undefined;
  let normalPrecision: number | undefined;
  for (const input of inputs) {
    bytes.set(new Uint8Array(input.bytes), base);
    const end = base + input.bytes.byteLength;
    _span(base, 24, base, end);
    if (view.getUint16(base, true) !== 0x464e) {
      throw new RangeError('Invalid native fixup magic.');
    }
    const data =
      base +
      24 +
      view.getUint16(base + 2, true) * 16 +
      view.getUint16(base + 4, true) * 12 +
      view.getUint32(base + 12, true) * 10 +
      view.getUint32(base + 16, true) * 4 +
      view.getUint16(base + 8, true) * 2 +
      view.getUint32(base + 20, true);
    _span(data, 20, base, end);
    const count = view.getUint32(data, true);
    if (
      count < 1 ||
      count > 256 ||
      count !== view.getUint16(base + 6, true) ||
      clusters.length + count > 512
    ) {
      throw new RangeError('Unsupported native cluster count.');
    }
    const raw = data + 20 + count * 40;
    _span(data + 20, count * 40, base, end);
    _span(raw, view.getUint32(data + 4, true) * 16, base, end);
    _span(raw, 16 + count * 128, base, end);
    const page: Page = {
      id: input.pageIndex,
      base,
      end,
      data,
      clusters: count,
      totalRefs: view.getUint32(data + 8, true),
      firstCluster: clusters.length,
      dependencies: input.dependencies,
    };
    pages.set(page.id, page);
    for (let local = 0; local < count; local++) {
      const words: number[] = [];
      const disk: number[] = [];
      for (let i = 0; i < 32; i++) {
        words.push(
          view.getUint32(raw + 16 + Math.floor(i / 4) * count * 16 + local * 16 + (i & 3) * 4, true)
        );
      }
      for (let i = 0; i < 10; i++) {
        disk.push(view.getUint32(data + 20 + local * 40 + i * 4, true));
      }
      const vertices = words[0]! & 16383;
      const tris = words[1]! & 255;
      const attr = words[21]!;
      const packed = words[7]!;
      const pos = ((packed >>> 3) & 63) - 20;
      const norm = (packed >>> 24) & 15;
      if (
        vertices < 1 ||
        vertices > 256 ||
        tris < 1 ||
        tris > 128 ||
        disk[7]! > vertices ||
        (attr & 0x08c00000) !== 0 ||
        words[24] !== 0 ||
        words[25] !== 0 ||
        words[26] !== 0 ||
        norm === 0
      ) {
        throw new RangeError('Unsupported native triangle/attribute profile.');
      }
      precision ??= pos;
      normalPrecision ??= norm;
      if (pos !== precision || norm !== normalPrecision) {
        throw new RangeError('Reference copying requires matching native position/normal precision.');
      }
      const references: number[] = [];
      const mask = data + view.getUint32(data + 16, true) + local * 32;
      _span(mask, 32, base, end);
      for (let v = 0; v < vertices; v++) {
        if (((view.getUint32(mask + (v >>> 5) * 4, true) >>> (v & 31)) & 1) !== 0) {
          references.push(v);
        }
      }
      if (references.length !== disk[7]) {
        throw new RangeError('Native vertex reference count mismatch.');
      }
      clusters.push({ page, local, words, disk, vertexBase: outputVertexBase + vertexCount, references });
      vertexCount += vertices;
      referenceCount += references.length;
    }
    base += Math.ceil(input.bytes.byteLength / 4) * 4;
  }
  const targets = new Uint32Array(vertexCount);
  const state = new Uint8Array(vertexCount);
  const parameters = new Uint32Array(clusters.length * 64 + vertexCount);
  const refTable = clusters.length * 64;
  for (let i = 0; i < vertexCount; i++) {
    targets[i] = outputVertexBase + i;
    state[i] = 2;
  }
  for (let c = 0; c < clusters.length; c++) {
    const cluster = clusters[c]!;
    const { page, local, words: w, disk: d, references } = cluster;
    const vertices = w[0]! & 16383;
    const nonrefs = vertices - references.length;
    const bits = [(w[7]! >>> 9) & 31, (w[7]! >>> 14) & 31, (w[7]! >>> 19) & 31];
    // UE permits a constant axis with zero quantization bits,including planar facade clusters.
    if (bits.some((x) => x > 24)) {
      throw new RangeError('Unsupported native position bits.');
    }
    const posBytes = Math.ceil(Math.max(...bits) / 8);
    const normalBytes = Math.ceil(normalPrecision! / 8);
    const low = page.data + d[4]!;
    const mid = page.data + d[5]!;
    const high = page.data + d[6]!;
    const normalLow = low + (posBytes >= 1 ? nonrefs * 3 : 0);
    const normalMid = mid + (posBytes >= 2 ? nonrefs * 3 : 0);
    const normalHigh = high + (posBytes >= 3 ? nonrefs * 3 : 0);
    _span(low, nonrefs * (posBytes >= 1 ? 5 : 2), page.base, page.end);
    if (posBytes >= 2) {
      _span(mid, nonrefs * 3, page.base, page.end);
    }
    if (posBytes >= 3) {
      _span(high, nonrefs * 3, page.base, page.end);
    }
    if (normalBytes >= 2) {
      _span(normalMid, nonrefs * 2, page.base, page.end);
    }
    const strip = page.data + view.getUint32(page.data + 12, true) + local * 48;
    const index = page.data + d[1]!;
    _span(strip, 48, page.base, page.end);
    _span(index, 0, page.base, page.end);
    // ROOT_LEAF alone also marks a root-page PART of an unavailable cross-page group.
    // ROOT_GROUP proves the whole group is inside roots; only its root-leaf members form this fixed root-only cut.
    const selected =
      cut === 'all' || (cut === 'root' ? page.id === 0 && (w[19]! & 9) === 9 : (w[19]! & 4) !== 0);
    const indexBase = selected ? outputIndexBase + triangleCount * 3 : 0xffffffff;
    if (selected) {
      triangleCount += w[1]! & 255;
    }
    parameters.set(
      [
        vertices,
        w[1]! & 255,
        strip,
        index,
        d[8]!,
        d[9]!,
        low,
        mid,
        high,
        posBytes,
        normalLow,
        normalMid,
        normalHigh,
        normalBytes,
        w[4]!,
        w[5]!,
        w[6]!,
        ...bits,
        precision!,
        normalPrecision!,
        page.data + view.getUint32(page.data + 16, true) + local * 32,
        cluster.vertexBase,
        indexBase,
        references.length,
        page.totalRefs,
        page.data + d[3]!,
        page.data + d[2]!,
        w[19]! & 15,
        page.id,
        local,
      ],
      c * 64
    );
    parameters[c * 64 + 37] = refTable;
    parameters[c * 64 + 38] = outputVertexBase;
    // These are vertex ADDRESSES only. Position, normal and triangle strip decoding remain on GPU.
    let previous = 0;
    _span(page.data + d[3]!, references.length, page.base, page.end);
    _span(page.data + d[3]! + page.totalRefs, references.length, page.base, page.end);
    for (let r = 0; r < references.length; r++) {
      const mapIndex = bytes[page.data + d[3]! + r]!;
      const mapAddress = page.data + d[2]! + mapIndex * 4;
      _span(mapAddress, 4, page.base, page.end);
      const mapping = view.getUint32(mapAddress, true);
      const dependency = mapping >>> 8;
      const targetId = dependency === 0 ? page.id : page.dependencies[dependency - 1]!;
      const targetPage = pages.get(targetId);
      const cached = targetPage === undefined ? dependencies?.get(targetId) : undefined;
      const localCluster = mapping & 255;
      const delta = bytes[page.data + d[3]! + page.totalRefs + r]!;
      previous += (delta >>> 1) ^ -(delta & 1);
      const vertex = previous & 255;
      const destination = cluster.vertexBase + references[r]! - outputVertexBase;
      if (targetPage !== undefined) {
        if (localCluster >= targetPage.clusters) {
          throw new RangeError('Native reference cluster out of range.');
        }
        const target = clusters[targetPage.firstCluster + localCluster]!;
        if (vertex >= (target.words[0]! & 16383)) {
          throw new RangeError('Native reference vertex out of range.');
        }
        targets[destination] = target.vertexBase + vertex;
        state[destination] = 0;
      } else {
        if (cached === undefined) {
          throw new RangeError('Missing native reference page dependency.');
        }
        if (cached.positionPrecision !== precision || cached.normalPrecision !== normalPrecision) {
          throw new RangeError('Reference copying requires matching native position/normal precision.');
        }
        if (
          localCluster * 2 + 1 >= cached.clusters.length ||
          vertex >= cached.clusters[localCluster * 2 + 1]!
        ) {
          throw new RangeError('Native reference vertex/cluster out of range.');
        }
        targets[destination] =
          cached.targets[cached.clusters[localCluster * 2]! - cached.vertexBase + vertex]!;
        // Cached addresses already terminate at independent vertices from a completed earlier installation phase.
        state[destination] = 2;
      }
    }
  }
  // Resolve a finite address graph once; GPU reference work reads independent outputs only, so no same-pass read/write races.
  const stack: number[] = [];
  for (let i = 0; i < vertexCount; i++) {
    if (state[i] === 2) {
      continue;
    }
    let current = i;
    stack.length = 0;
    while (state[current] !== 2) {
      if (state[current] === 1) {
        throw new RangeError('Cyclic native vertex references.');
      }
      state[current] = 1;
      stack.push(current);
      current = targets[current]! - outputVertexBase;
    }
    const terminal = targets[current]!;
    for (let j = stack.length - 1; j >= 0; j--) {
      targets[stack[j]!] = terminal;
      state[stack[j]!] = 2;
    }
  }
  if (triangleCount === 0 || vertexCount * 24 + triangleCount * 12 > 32 * 1024 * 1024) {
    throw new RangeError('Empty or excessive native cut output.');
  }
  parameters.set(targets, refTable);
  const bounds = new Uint32Array(clusters.length * 2);
  for (let c = 0; c < clusters.length; c++) {
    bounds[c * 2] = clusters[c]!.vertexBase;
    bounds[c * 2 + 1] = clusters[c]!.words[0]! & 16383;
  }
  return {
    data: {
      source,
      parameters,
      vertexCount,
      triangleCount,
      clusterCount: clusters.length,
      referenceCount,
      pageCount: inputs.length,
    },
    metadata: {
      vertexBase: outputVertexBase,
      clusters: bounds,
      targets,
      positionPrecision: precision!,
      normalPrecision: normalPrecision!,
    },
  };
}
/**
 * @private A native byte address can be unaligned; check its owning page, not the concatenated allocation alone.
 */
function _span(offset: number, size: number, start: number, end: number): void {
  if (offset < start || size < 0 || offset + size > end) {
    throw new RangeError('Native page byte range is truncated.');
  }
}
