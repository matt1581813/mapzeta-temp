import { MeshoptDecoder } from '../../../codecs/meshopt/meshopt_decoder.mjs';
import type {
  DecodedFeaturePage,
  FeatureDescriptor,
  FeatureIdentity,
  FeatureLookup,
  FeatureReadPagesRequest,
  FeatureResolveTargetsRequest,
  FeatureTargetMatch,
  FeatureTargetResolution,
} from '../../../../shared/nanite/NativeStream.js';

const none = 0xffffffff;
const strides = [32, 24, 12, 12, 20, 28, 1];
const MAX_CACHED_DIRECTORIES = 16;
const PAGE_READ_CONCURRENCY = 8;

async function range(
  q: FeatureDescriptor,
  offset: number,
  length: number,
  signal: AbortSignal
): Promise<DataView> {
  if (length === 0 || offset + length > q.total) throw new RangeError('MZFT range exceeds file.');
  const response = await fetch(q.url, {
    headers: { Range: 'bytes=' + offset + '-' + (offset + length - 1) },
    signal,
  });
  if (
    response.status !== 206 ||
    response.headers.get('content-range') !== 'bytes ' + offset + '-' + (offset + length - 1) + '/' + q.total
  ) {
    throw new Error('MZFT Range failed (' + response.status + ') ' + q.url);
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== length) throw new Error('Truncated MZFT range.');
  return new DataView(bytes);
}

interface ParsedDirectory {
  readonly word: (at: number) => number;
  readonly data: DataView;
  readonly tables: readonly { readonly count: number; readonly start: number; readonly stride: number }[];
  readonly version: 1 | 2;
  readonly find: (table: number, keys: readonly number[]) => number | undefined;
}

interface SetInfo {
  readonly set: number;
  readonly kind: 0 | 1;
  readonly globalStart: number;
  readonly count: number;
}

interface SetLocalRef {
  readonly set: number;
  readonly localId: number;
}

interface ReverseIndex {
  readonly sets: readonly SetInfo[];
  readonly byFeatureId: Map<bigint, SetLocalRef[]>;
  readonly byMeshPrimitive: Map<string, SetLocalRef[]>;
  readonly byPrimitive: Map<number, SetLocalRef[]>;
  readonly instBindings: Map<string, number[]>;
  readonly geomBindings: Map<string, number[]>;
  readonly pagedGeometriesBySet: Map<number, readonly number[]>;
}

interface CachedFile {
  readonly token: string;
  readonly url: string;
  readonly total: number;
  readonly length: number;
  readonly dir: ParsedDirectory;
  page?: { offset: number; data: DataView };
  reverse?: ReverseIndex;
}

function directory(data: DataView, q: FeatureDescriptor): ParsedDirectory {
  const word = (at: number) => data.getUint32(at, true);
  const version = word(4);
  if (
    word(0) !== 0x54465a4d ||
    !(version === 1 || version === 2) ||
    word(8) !== q.total ||
    word(12) !== q.length
  )
    throw new Error('Invalid MZFT header.');
  let offset = 56;
  const tables = strides.map((stride, i) => {
    const count = word(16 + i * 4),
      start = offset;
    offset += count * stride;
    return { count, start, stride };
  });
  if (offset !== q.length) throw new Error('Invalid MZFT tables.');
  function find(table: number, keys: readonly number[]): number | undefined {
    const { count, start, stride } = tables[table]!;
    let lo = 0,
      hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1,
        at = start + mid * stride;
      let cmp = 0;
      for (let i = 0; i < keys.length && !cmp; i++) cmp = word(at + i * 4) - keys[i]!;
      if (!cmp) return at;
      if (cmp < 0) lo = mid + 1;
      else hi = mid;
    }
    return undefined;
  }
  return { word, data, tables, version: version as 1 | 2, find };
}

function buildReverseIndex(dir: ParsedDirectory): ReverseIndex {
  const { word, data, tables } = dir;
  const sets: SetInfo[] = [];
  for (let set = 0; set < tables[0]!.count; set++) {
    const row = tables[0]!.start + set * 32;
    const kind = word(row) === 1 ? 1 : 0;
    sets.push({
      set,
      kind,
      globalStart: word(row + 12),
      count: word(row + 16),
    });
  }
  const byFeatureId = new Map<bigint, SetLocalRef[]>();
  const byMeshPrimitive = new Map<string, SetLocalRef[]>();
  const byPrimitive = new Map<number, SetLocalRef[]>();
  const pushRef = <K>(map: Map<K, SetLocalRef[]>, key: K, ref: SetLocalRef): void => {
    let list = map.get(key);
    if (list === undefined) {
      list = [];
      map.set(key, list);
    }
    list.push(ref);
  };
  for (const s of sets) {
    for (let localId = 0; localId < s.count; localId++) {
      const global = s.globalStart + localId;
      if (global >= tables[1]!.count) {
        throw new RangeError('MZFT identity outside dictionary.');
      }
      const at = tables[1]!.start + global * 24;
      const fid = data.getBigUint64(at, true);
      const mesh = word(at + 8);
      const prim = word(at + 12);
      const ref: SetLocalRef = { set: s.set, localId };
      pushRef(byFeatureId, fid, ref);
      if (mesh !== none) {
        pushRef(byMeshPrimitive, `${mesh}:${prim}`, ref);
        pushRef(byPrimitive, prim, ref);
      }
    }
  }
  const instBindings = new Map<string, number[]>();
  const pushNum = (map: Map<string, number[]>, key: string, value: number): void => {
    let list = map.get(key);
    if (list === undefined) {
      list = [];
      map.set(key, list);
    }
    list.push(value);
  };
  for (let i = 0; i < tables[2]!.count; i++) {
    const at = tables[2]!.start + i * 12;
    const comp = word(at);
    const set = word(at + 4);
    const localId = word(at + 8);
    if (localId !== none) {
      pushNum(instBindings, `${set}:${localId}`, comp);
    }
  }
  const geomBindings = new Map<string, number[]>();
  for (let i = 0; i < tables[3]!.count; i++) {
    const at = tables[3]!.start + i * 12;
    const geom = word(at);
    const set = word(at + 4);
    const localId = word(at + 8);
    if (localId !== none) {
      pushNum(geomBindings, `${set}:${localId}`, geom);
    }
  }
  const pagedSetGeoms = new Map<number, Set<number>>();
  for (let i = 0; i < tables[4]!.count; i++) {
    const at = tables[4]!.start + i * 20;
    const geom = word(at);
    const set = word(at + 8);
    let gSet = pagedSetGeoms.get(set);
    if (gSet === undefined) {
      gSet = new Set();
      pagedSetGeoms.set(set, gSet);
    }
    gSet.add(geom);
  }
  const pagedGeometriesBySet = new Map<number, readonly number[]>();
  for (const [set, gSet] of pagedSetGeoms) {
    pagedGeometriesBySet.set(set, Object.freeze([...gSet]));
  }
  return {
    sets,
    byFeatureId,
    byMeshPrimitive,
    byPrimitive,
    instBindings,
    geomBindings,
    pagedGeometriesBySet,
  };
}

async function pageData(
  q: FeatureDescriptor,
  offset: number,
  bytes: number,
  version: number,
  signal: AbortSignal
): Promise<DataView<ArrayBuffer>> {
  const stored = await range(q, offset, bytes, signal);
  if (version === 1) {
    const copy = new Uint8Array(stored.byteLength);
    copy.set(new Uint8Array(stored.buffer, stored.byteOffset, stored.byteLength));
    return new DataView(copy.buffer);
  }
  const count = stored.getUint32(0, true);
  if (!count || count > 4 * 1024 * 1024) throw new RangeError('MZFT page exceeds decoded geometry budget.');
  await MeshoptDecoder.ready;
  const decoded = new Uint8Array(count * 4);
  MeshoptDecoder.decodeVertexBuffer(decoded, count, 4, new Uint8Array(stored.buffer, 4));
  return new DataView(decoded.buffer);
}

function localId(p: DataView, version: number, q: FeatureLookup, count: number): number | undefined {
  const word = (at: number) => p.getUint32(at, true);
  const n = word(0),
    stride = version === 2 ? 20 : 16;
  if (4 + n * stride > p.byteLength) throw new RangeError('Truncated MZFT cluster table.');
  let lo = 0,
    hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1,
      at = 4 + stride * mid,
      id = word(at);
    if (id < q.cluster) {
      lo = mid + 1;
      continue;
    }
    if (id > q.cluster) {
      hi = mid;
      continue;
    }
    if (q.triangle >= word(at + 4)) throw new RangeError('MZFT triangle outside cluster.');
    const mode = word(at + 8),
      base = word(at + 12);
    if (mode === 0) return base;
    if (mode !== 1 && !(version === 2 && mode === 2)) throw new Error('Unknown MZFT Feature ID encoding.');
    const index = mode === 2 ? q.vertex : q.triangle;
    if (version === 2 && index >= word(at + 16)) throw new RangeError('MZFT element outside cluster.');
    const width = version === 1 ? 4 : count <= 255 ? 1 : count <= 65535 ? 2 : 4;
    const pos = base + index * width;
    const value = width === 1 ? p.getUint8(pos) : width === 2 ? p.getUint16(pos, true) : word(pos);
    return value === (width === 1 ? 255 : width === 2 ? 65535 : none) ? none : value;
  }
  return undefined;
}

/** Retains a bounded LRU of MZFT directories and supports click lookup plus on-demand style page reads. */
export class MzftReader {
  private readonly _files = new Map<string, CachedFile>();

  clear(): void {
    this._files.clear();
  }

  private async _getFile(q: FeatureDescriptor, signal: AbortSignal): Promise<CachedFile> {
    const existing = this._files.get(q.token);
    if (
      existing !== undefined &&
      existing.url === q.url &&
      existing.total === q.total &&
      existing.length === q.length
    ) {
      // Refresh LRU order.
      this._files.delete(q.token);
      this._files.set(q.token, existing);
      return existing;
    }
    const dir = directory(await range(q, 0, q.length, signal), q);
    const created: CachedFile = {
      token: q.token,
      url: q.url,
      total: q.total,
      length: q.length,
      dir,
    };
    if (this._files.has(q.token)) {
      this._files.delete(q.token);
    } else if (this._files.size >= MAX_CACHED_DIRECTORIES) {
      const oldest = this._files.keys().next().value;
      if (oldest !== undefined) {
        this._files.delete(oldest);
      }
    }
    this._files.set(q.token, created);
    return created;
  }

  async read(q: FeatureLookup, signal: AbortSignal): Promise<FeatureIdentity> {
    const file = await this._getFile(q, signal);
    const { word, data, tables, version, find } = file.dir;
    for (let set = 0; set < tables[0]!.count; set++) {
      const row = tables[0]!.start + set * 32,
        count = word(row + 16),
        inst = word(row) === 1;
      let local: number | undefined;
      const record = inst ? undefined : find(4, [q.geometry, q.page, set]);
      if (record !== undefined) {
        const offset = word(record + 12);
        if (file.page?.offset !== offset)
          file.page = { offset, data: await pageData(q, offset, word(record + 16), version, signal) };
        local = localId(file.page.data, version, q, count);
      }
      if (local === undefined) {
        const b = find(inst ? 2 : 3, [inst ? q.component : q.geometry, set]);
        if (b !== undefined) local = word(b + 8);
      }
      if (local === undefined || local === none) continue;
      const global = word(row + 12) + local;
      if (local >= count || global >= tables[1]!.count)
        throw new RangeError('MZFT identity outside dictionary.');
      const at = tables[1]!.start + global * 24,
        id = data.getBigUint64(at, true),
        mesh = word(at + 8),
        table = word(at + 16);
      return {
        featureId: id <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : id,
        ...(mesh === none ? {} : { sourceMesh: mesh, sourcePrimitive: word(at + 12) }),
        ...(table === none ? {} : { metadata: { propertyTable: table, row: word(at + 20) } }),
      };
    }
    return {};
  }

  /**
   * Resolve featureId or (sourceMesh, sourcePrimitive) queries to MZFT (set, localId) and binding targets.
   */
  async resolveTargets(
    request: FeatureResolveTargetsRequest,
    signal: AbortSignal
  ): Promise<readonly FeatureTargetResolution[]> {
    const file = await this._getFile(request, signal);
    const index = (file.reverse ??= buildReverseIndex(file.dir));
    const empty: readonly number[] = Object.freeze([]);
    return request.queries.map((query): FeatureTargetResolution => {
      let refs: readonly SetLocalRef[] | undefined;
      if (query.kind === 'feature') {
        refs = index.byFeatureId.get(BigInt(query.featureId));
      } else if (query.sourceMesh !== undefined) {
        refs = index.byMeshPrimitive.get(`${query.sourceMesh}:${query.sourcePrimitive}`);
      } else {
        refs = index.byPrimitive.get(query.sourcePrimitive);
      }
      if (refs === undefined || refs.length === 0) {
        return { matches: [] };
      }
      const matches: FeatureTargetMatch[] = refs.map((ref) => {
        const s = index.sets[ref.set]!;
        const key = `${ref.set}:${ref.localId}`;
        const constantComponents = s.kind === 1 ? (index.instBindings.get(key) ?? empty) : empty;
        const constantGeometries = s.kind === 0 ? (index.geomBindings.get(key) ?? empty) : empty;
        const pagedGeometries = s.kind === 0 ? (index.pagedGeometriesBySet.get(ref.set) ?? empty) : empty;
        return {
          set: ref.set,
          setKind: s.kind,
          localId: ref.localId,
          localCount: s.count,
          constantComponents,
          constantGeometries,
          pagedGeometries,
        };
      });
      return { matches };
    });
  }

  /**
   * Batch Range-fetch and decode MZFT per-cluster feature pages for on-demand GPU upload.
   * Each returned ArrayBuffer is exclusively owned so the caller may transfer it zero-copy.
   */
  async readPages(
    request: FeatureReadPagesRequest,
    signal: AbortSignal
  ): Promise<readonly DecodedFeaturePage[]> {
    const file = await this._getFile(request, signal);
    const { word, tables, version, find } = file.dir;
    const totalSets = tables[0]!.count;
    const results = new Array<DecodedFeaturePage>(request.pages.length);

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (!signal.aborted && cursor < request.pages.length) {
        const i = cursor++;
        const sel = request.pages[i]!;
        if (sel.set >= totalSets) {
          throw new RangeError(`MZFT feature set ${sel.set} out of range (${totalSets}).`);
        }
        const row = tables[0]!.start + sel.set * 32;
        const localCount = word(row + 16);
        const inst = word(row) === 1;
        const record = inst ? undefined : find(4, [sel.geometry, sel.page, sel.set]);
        if (record !== undefined) {
          const offset = word(record + 12);
          const length = word(record + 16);
          const decoded = await pageData(request, offset, length, version, signal);
          results[i] = {
            geometry: sel.geometry,
            page: sel.page,
            set: sel.set,
            version,
            localCount,
            bytes: decoded.buffer,
            constantLocalId: undefined,
          };
        } else {
          const bind = inst ? undefined : find(3, [sel.geometry, sel.set]);
          const constant = bind === undefined ? undefined : word(bind + 8);
          results[i] = {
            geometry: sel.geometry,
            page: sel.page,
            set: sel.set,
            version,
            localCount,
            bytes: undefined,
            constantLocalId: constant === none ? undefined : constant,
          };
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PAGE_READ_CONCURRENCY, request.pages.length) }, worker)
    );
    signal.throwIfAborted();
    return results;
  }
}
