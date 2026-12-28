import { MeshoptDecoder } from '../../codecs/meshopt/meshopt_decoder.mjs';
import type {
  DecodedFeatureBounds,
  DecodedFeatureNodeGeomEntry,
  DecodedFeaturePage,
  DecodedFeatureRefitGeomEntry,
  FeatureDescriptor,
  FeatureIdentity,
  FeatureLookup,
  FeatureReadBoundsRequest,
  FeatureReadPagesRequest,
  FeatureResolveTargetsRequest,
  FeatureTargetMatch,
  FeatureTargetResolution,
} from '../../../shared/nanite/NativeStream.js';

const none = 0xffffffff;
const MZFB_MAGIC = 0x42465a4d;
const strides = [32, 24, 12, 12, 20, 28, 1];
const MAX_CACHED_DIRECTORIES = 16;
const PAGE_READ_CONCURRENCY = 12;
const COALESCE_GAP_BYTES = 64 * 1024;
const COALESCE_MAX_SPAN_BYTES = 4 * 1024 * 1024;
const _f32Scratch = new Float32Array(1);
const _u32Scratch = new Uint32Array(_f32Scratch.buffer);

function floatToOrderedU32(v: number): number {
  _f32Scratch[0] = v;
  const u = _u32Scratch[0]!;
  return ((u & 0x80000000) !== 0 ? ~u : u | 0x80000000) >>> 0;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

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
  readonly version: 1 | 2 | 3;
  readonly v3Flags: number;
  readonly boundsBlockOffset: number;
  readonly boundsBlockBytes: number;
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
  const headerBytes = version === 3 ? 64 : 56;
  if (
    data.byteLength < headerBytes ||
    word(0) !== 0x54465a4d ||
    !(version === 1 || version === 2 || version === 3) ||
    word(8) !== q.total ||
    word(12) !== q.length
  )
    throw new Error('Invalid MZFT header.');
  let v3Flags = 0;
  let boundsBlockOffset = 0;
  let boundsBlockBytes = 0;
  if (version === 3) {
    v3Flags = word(52);
    boundsBlockOffset = word(56);
    boundsBlockBytes = word(60);
    if (
      boundsBlockBytes > 0 &&
      (boundsBlockOffset < q.length || boundsBlockOffset + boundsBlockBytes > q.total)
    ) {
      throw new RangeError('Invalid MZFT v3 bounds block range.');
    }
  }
  let offset = headerBytes;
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
  return {
    word,
    data,
    tables,
    version: version as 1 | 2 | 3,
    v3Flags,
    boundsBlockOffset,
    boundsBlockBytes,
    find,
  };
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

function decodePageSlice(stored: DataView, version: 1 | 2 | 3): ArrayBuffer {
  if (version === 1) {
    const copy = new Uint8Array(stored.byteLength);
    copy.set(new Uint8Array(stored.buffer, stored.byteOffset, stored.byteLength));
    return copy.buffer;
  }
  if (stored.byteLength < 4) {
    throw new RangeError('Truncated MZFT v2+ page payload.');
  }
  const count = stored.getUint32(0, true);
  if (!count || count > 4 * 1024 * 1024) throw new RangeError('MZFT page exceeds decoded geometry budget.');
  const decoded = new Uint8Array(count * 4);
  MeshoptDecoder.decodeVertexBuffer(
    decoded,
    count,
    4,
    new Uint8Array(stored.buffer, stored.byteOffset + 4, stored.byteLength - 4)
  );
  return decoded.buffer;
}

async function pageData(
  q: FeatureDescriptor,
  offset: number,
  bytes: number,
  version: 1 | 2 | 3,
  signal: AbortSignal
): Promise<DataView<ArrayBuffer>> {
  const stored = await range(q, offset, bytes, signal);
  if (version >= 2) {
    await MeshoptDecoder.ready;
  }
  return new DataView(decodePageSlice(stored, version));
}

function localId(p: DataView, version: number, q: FeatureLookup, count: number): number | undefined {
  const word = (at: number) => p.getUint32(at, true);
  const isV2Plus = version >= 2;
  const n = word(0),
    stride = isV2Plus ? 20 : 16;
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
    if (mode !== 1 && !(isV2Plus && mode === 2)) throw new Error('Unknown MZFT Feature ID encoding.');
    const index = mode === 2 ? q.vertex : q.triangle;
    if (isV2Plus && index >= word(at + 16)) throw new RangeError('MZFT element outside cluster.');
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
  private readonly _inflightDirs = new Map<string, Promise<CachedFile>>();

  clear(): void {
    this._files.clear();
    this._inflightDirs.clear();
  }

  private async _getFile(q: FeatureDescriptor, signal: AbortSignal): Promise<CachedFile> {
    signal.throwIfAborted();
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
    const flightKey = `${q.token}\0${q.url}\0${q.total}\0${q.length}`;
    let pending = this._inflightDirs.get(flightKey);
    if (pending === undefined) {
      // Deduplicate concurrent directory fetches (e.g. parallel resolveTargets + readBounds on first explode).
      const internalAc = new AbortController();
      pending = (async () => {
        const dir = directory(await range(q, 0, q.length, internalAc.signal), q);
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
      })().finally(() => {
        if (this._inflightDirs.get(flightKey) === pending) {
          this._inflightDirs.delete(flightKey);
        }
      });
      this._inflightDirs.set(flightKey, pending);
    }
    const file = await pending;
    signal.throwIfAborted();
    return file;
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
    const empty: readonly number[] = Object.freeze([]);
    const onlyAllQueries = request.queries.length > 0 && request.queries.every((q) => q.kind === 'all');
    if (onlyAllQueries && file.reverse === undefined) {
      // Lightweight directory scan for 'all' catalog queries without constructing full reverse maps.
      const { word, tables } = file.dir;
      const setCount = tables[0]!.count;
      const setInfos: SetInfo[] = [];
      for (let set = 0; set < setCount; set++) {
        const row = tables[0]!.start + set * 32;
        setInfos.push({
          set,
          kind: word(row) === 1 ? 1 : 0,
          globalStart: word(row + 12),
          count: word(row + 16),
        });
      }
      const compBySet = new Map<number, number[]>();
      const compLocalIdBySet = new Map<number, number[]>();
      for (let i = 0; i < tables[2]!.count; i++) {
        const at = tables[2]!.start + i * 12;
        const comp = word(at);
        const set = word(at + 4);
        const localId = word(at + 8);
        if (localId !== none) {
          let list = compBySet.get(set);
          let idList = compLocalIdBySet.get(set);
          if (list === undefined || idList === undefined) {
            list = [];
            idList = [];
            compBySet.set(set, list);
            compLocalIdBySet.set(set, idList);
          }
          list.push(comp);
          idList.push(localId);
        }
      }
      const geomBySet = new Map<number, number[]>();
      const geomLocalIdBySet = new Map<number, number[]>();
      for (let i = 0; i < tables[3]!.count; i++) {
        const at = tables[3]!.start + i * 12;
        const geom = word(at);
        const set = word(at + 4);
        const localId = word(at + 8);
        if (localId !== none) {
          let list = geomBySet.get(set);
          let idList = geomLocalIdBySet.get(set);
          if (list === undefined || idList === undefined) {
            list = [];
            idList = [];
            geomBySet.set(set, list);
            geomLocalIdBySet.set(set, idList);
          }
          list.push(geom);
          idList.push(localId);
        }
      }
      const pagedBySet = new Map<number, Set<number>>();
      for (let i = 0; i < tables[4]!.count; i++) {
        const at = tables[4]!.start + i * 20;
        const geom = word(at);
        const set = word(at + 8);
        let gSet = pagedBySet.get(set);
        if (gSet === undefined) {
          gSet = new Set();
          pagedBySet.set(set, gSet);
        }
        gSet.add(geom);
      }
      const matches: FeatureTargetMatch[] = setInfos.map((s) => ({
        set: s.set,
        setKind: s.kind,
        localId: 0,
        localCount: s.count,
        constantComponents: s.kind === 1 ? (compBySet.get(s.set) ?? empty) : empty,
        constantComponentLocalIds: s.kind === 1 ? (compLocalIdBySet.get(s.set) ?? empty) : empty,
        constantGeometries: s.kind === 0 ? (geomBySet.get(s.set) ?? empty) : empty,
        constantGeometryLocalIds: s.kind === 0 ? (geomLocalIdBySet.get(s.set) ?? empty) : empty,
        pagedGeometries: s.kind === 0 ? Object.freeze([...(pagedBySet.get(s.set) ?? [])]) : empty,
      }));
      return request.queries.map(() => ({ matches }));
    }
    const index = (file.reverse ??= buildReverseIndex(file.dir));
    return request.queries.map((query): FeatureTargetResolution => {
      if (query.kind === 'all') {
        const matches: FeatureTargetMatch[] = index.sets.map((s) => {
          const prefix = `${s.set}:`;
          const constantComponents: number[] = [];
          const constantComponentLocalIds: number[] = [];
          const constantGeometries: number[] = [];
          const constantGeometryLocalIds: number[] = [];
          if (s.kind === 1) {
            for (const [key, list] of index.instBindings) {
              if (key.startsWith(prefix)) {
                const localId = Number(key.slice(prefix.length));
                for (const c of list) {
                  constantComponents.push(c);
                  constantComponentLocalIds.push(localId);
                }
              }
            }
          } else {
            for (const [key, list] of index.geomBindings) {
              if (key.startsWith(prefix)) {
                const localId = Number(key.slice(prefix.length));
                for (const g of list) {
                  constantGeometries.push(g);
                  constantGeometryLocalIds.push(localId);
                }
              }
            }
          }
          return {
            set: s.set,
            setKind: s.kind,
            localId: 0,
            localCount: s.count,
            constantComponents,
            constantComponentLocalIds,
            constantGeometries,
            constantGeometryLocalIds,
            pagedGeometries: s.kind === 0 ? (index.pagedGeometriesBySet.get(s.set) ?? empty) : empty,
          };
        });
        return { matches };
      }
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
   * Batch Range-fetch (with adjacent span coalescing) and decode MZFT per-cluster feature pages
   * for on-demand GPU upload. Each returned ArrayBuffer is exclusively owned for zero-copy transfer.
   */
  async readPages(
    request: FeatureReadPagesRequest,
    signal: AbortSignal
  ): Promise<readonly DecodedFeaturePage[]> {
    const file = await this._getFile(request, signal);
    const { word, tables, version, find } = file.dir;
    const totalSets = tables[0]!.count;
    const results = new Array<DecodedFeaturePage>(request.pages.length);

    interface PagedJob {
      readonly index: number;
      readonly geometry: number;
      readonly page: number;
      readonly set: number;
      readonly localCount: number;
      readonly offset: number;
      readonly length: number;
    }
    const pagedJobs: PagedJob[] = [];

    for (let i = 0; i < request.pages.length; i++) {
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
        pagedJobs.push({
          index: i,
          geometry: sel.geometry,
          page: sel.page,
          set: sel.set,
          localCount,
          offset,
          length,
        });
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

    if (pagedJobs.length === 0) {
      signal.throwIfAborted();
      return results;
    }

    // Sort by file offset and coalesce nearby page ranges into bulk HTTP 206 fetches.
    if (pagedJobs.length > 1) {
      pagedJobs.sort((a, b) => a.offset - b.offset);
    }
    interface RangeSpan {
      start: number;
      end: number;
      readonly jobs: PagedJob[];
    }
    const spans: RangeSpan[] = [];
    for (let i = 0; i < pagedJobs.length; i++) {
      const job = pagedJobs[i]!;
      const jobEnd = job.offset + job.length;
      const prev = spans.length > 0 ? spans[spans.length - 1] : undefined;
      if (
        prev !== undefined &&
        job.offset <= prev.end + COALESCE_GAP_BYTES &&
        Math.max(prev.end, jobEnd) - prev.start <= COALESCE_MAX_SPAN_BYTES
      ) {
        if (jobEnd > prev.end) {
          prev.end = jobEnd;
        }
        prev.jobs.push(job);
      } else {
        spans.push({ start: job.offset, end: jobEnd, jobs: [job] });
      }
    }

    if (version >= 2) {
      await MeshoptDecoder.ready;
      signal.throwIfAborted();
    }

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (!signal.aborted && cursor < spans.length) {
        const span = spans[cursor++]!;
        const spanView = await range(request, span.start, span.end - span.start, signal);
        for (let j = 0; j < span.jobs.length; j++) {
          const job = span.jobs[j]!;
          const relOffset = job.offset - span.start;
          const sliceView = new DataView(spanView.buffer, spanView.byteOffset + relOffset, job.length);
          const decodedBuffer = decodePageSlice(sliceView, version);
          results[job.index] = {
            geometry: job.geometry,
            page: job.page,
            set: job.set,
            version,
            localCount: job.localCount,
            bytes: decodedBuffer,
            constantLocalId: undefined,
          };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PAGE_READ_CONCURRENCY, spans.length) }, worker));
    signal.throwIfAborted();
    return results;
  }

  /**
   * Read and decode the optional MZFT v3 trailing `MZFB` precomputed bounds block in a single
   * Range fetch. Returns `hasFeatureBounds: false` for v1/v2 files so callers fall back cleanly.
   */
  async readBounds(request: FeatureReadBoundsRequest, signal: AbortSignal): Promise<DecodedFeatureBounds> {
    const file = await this._getFile(request, signal);
    const { version, v3Flags, boundsBlockOffset, boundsBlockBytes, tables } = file.dir;
    const dirFeatureCount = tables[1]!.count;
    if (version < 3 || (v3Flags & 1) === 0 || boundsBlockBytes === 0) {
      return {
        version,
        hasFeatureBounds: false,
        hasNodeBounds: false,
        featureCount: dirFeatureCount,
      };
    }
    if (boundsBlockBytes < 76) {
      throw new RangeError('Truncated MZFT v3 bounds block.');
    }
    const [blockView] = await Promise.all([
      range(request, boundsBlockOffset, boundsBlockBytes, signal),
      MeshoptDecoder.ready,
    ]);
    signal.throwIfAborted();
    const bw = (at: number) => blockView.getUint32(at, true);
    if (bw(0) !== MZFB_MAGIC || bw(4) !== 1) {
      throw new Error('Invalid MZFB bounds block header.');
    }
    const featureCount = bw(8);
    const featEncodedBytes = bw(12);
    const geomHalfCount = bw(16);
    const nodeGeomCount = bw(20);
    const totalNodeRecords = bw(24);
    const nodeEncodedBytes = bw(28);
    const refitGeomCount = bw(32);
    const totalLeafSlots = bw(36);
    const totalLeafEdges = bw(40);
    const refitMetaEncodedBytes = bw(44);
    if (
      featureCount > 4 * 1024 * 1024 ||
      geomHalfCount > 1024 * 1024 ||
      totalNodeRecords > 16 * 1024 * 1024 ||
      refitGeomCount > 1024 * 1024 ||
      totalLeafSlots > 16 * 1024 * 1024 ||
      totalLeafEdges > 64 * 1024 * 1024
    ) {
      throw new RangeError('MZFB bounds block dimensions exceed safety limits.');
    }

    const fOrigX = blockView.getFloat32(48, true);
    const fOrigY = blockView.getFloat32(52, true);
    const fOrigZ = blockView.getFloat32(56, true);
    const fScaleX = blockView.getFloat32(60, true);
    const fScaleY = blockView.getFloat32(64, true);
    const fScaleZ = blockView.getFloat32(68, true);

    const featPayloadPadded = align4(featEncodedBytes);
    let cursor = 76;
    if (cursor + featPayloadPadded > blockView.byteLength) {
      throw new RangeError('MZFB feature payload truncated.');
    }
    const featureBoundsWords = new Uint32Array(Math.max(1, featureCount) * 8);
    if (featureCount > 0) {
      const rawFeat = new Uint8Array(featureCount * 16);
      MeshoptDecoder.decodeVertexBuffer(
        rawFeat,
        featureCount,
        16,
        new Uint8Array(blockView.buffer, blockView.byteOffset + cursor, featEncodedBytes)
      );
      const rdv = new DataView(rawFeat.buffer);
      for (let i = 0; i < featureCount; i++) {
        const ro = i * 16;
        const qx0 = rdv.getUint16(ro, true);
        const qy0 = rdv.getUint16(ro + 2, true);
        const qz0 = rdv.getUint16(ro + 4, true);
        const qx1 = rdv.getUint16(ro + 6, true);
        const qy1 = rdv.getUint16(ro + 8, true);
        const qz1 = rdv.getUint16(ro + 10, true);
        const repComp = rdv.getUint32(ro + 12, true);
        const dst = i * 8;
        if (qx0 <= qx1 && qy0 <= qy1 && qz0 <= qz1) {
          featureBoundsWords[dst] = floatToOrderedU32(fOrigX + qx0 * fScaleX);
          featureBoundsWords[dst + 1] = floatToOrderedU32(fOrigY + qy0 * fScaleY);
          featureBoundsWords[dst + 2] = floatToOrderedU32(fOrigZ + qz0 * fScaleZ);
          featureBoundsWords[dst + 3] = floatToOrderedU32(fOrigX + qx1 * fScaleX);
          featureBoundsWords[dst + 4] = floatToOrderedU32(fOrigY + qy1 * fScaleY);
          featureBoundsWords[dst + 5] = floatToOrderedU32(fOrigZ + qz1 * fScaleZ);
          featureBoundsWords[dst + 6] = repComp;
          featureBoundsWords[dst + 7] = 2; // Pre-locked exact bounds!
        } else {
          featureBoundsWords[dst] = 0xffffffff;
          featureBoundsWords[dst + 1] = 0xffffffff;
          featureBoundsWords[dst + 2] = 0xffffffff;
          featureBoundsWords[dst + 3] = 0;
          featureBoundsWords[dst + 4] = 0;
          featureBoundsWords[dst + 5] = 0;
          featureBoundsWords[dst + 6] = 0xffffffff;
          featureBoundsWords[dst + 7] = 0;
        }
      }
    }
    cursor += featPayloadPadded;

    let geomMaxHalfWords: Uint32Array<ArrayBuffer> | undefined;
    if (geomHalfCount > 0) {
      const ghBytes = geomHalfCount * 16;
      if (cursor + ghBytes > blockView.byteLength) {
        throw new RangeError('MZFB geomHalf table truncated.');
      }
      const copy = new Uint8Array(ghBytes);
      copy.set(new Uint8Array(blockView.buffer, blockView.byteOffset + cursor, ghBytes));
      geomMaxHalfWords = new Uint32Array(copy.buffer);
      cursor += ghBytes;
    }

    const hasNodeBounds = (v3Flags & 2) !== 0 && nodeGeomCount > 0 && totalNodeRecords > 0;
    let nodeGeoms: DecodedFeatureNodeGeomEntry[] | undefined;
    let nodeQuantHeader: Float32Array<ArrayBuffer> | undefined;
    let nodeCentroidWords: Uint32Array<ArrayBuffer> | undefined;
    if (hasNodeBounds) {
      const tableBytes = nodeGeomCount * 12;
      const quantBytes = 24;
      const nodePayloadPadded = align4(nodeEncodedBytes);
      if (cursor + tableBytes + quantBytes + nodePayloadPadded > blockView.byteLength) {
        throw new RangeError('MZFB node centroid bounds section truncated.');
      }
      nodeGeoms = new Array<DecodedFeatureNodeGeomEntry>(nodeGeomCount);
      for (let i = 0; i < nodeGeomCount; i++) {
        const at = cursor + i * 12;
        const geometry = blockView.getUint32(at, true);
        const childCount = blockView.getUint32(at + 4, true);
        const startRecord = blockView.getUint32(at + 8, true);
        if (startRecord + childCount > totalNodeRecords) {
          throw new RangeError('MZFB node geometry span out of bounds.');
        }
        nodeGeoms[i] = { geometry, childCount, startRecord };
      }
      cursor += tableBytes;

      nodeQuantHeader = new Float32Array(6);
      for (let i = 0; i < 6; i++) {
        nodeQuantHeader[i] = blockView.getFloat32(cursor + i * 4, true);
      }
      cursor += quantBytes;

      const nodeRaw = new Uint8Array(totalNodeRecords * 12);
      MeshoptDecoder.decodeVertexBuffer(
        nodeRaw,
        totalNodeRecords,
        12,
        new Uint8Array(blockView.buffer, blockView.byteOffset + cursor, nodeEncodedBytes)
      );
      nodeCentroidWords = new Uint32Array(nodeRaw.buffer);
      cursor += nodePayloadPadded;
    }

    const hasNodeRefit =
      (v3Flags & 4) !== 0 && refitGeomCount > 0 && totalLeafSlots > 0 && totalLeafEdges > 0;
    let refitEdgeWidthBytes: 2 | 4 | undefined;
    let refitGeoms: DecodedFeatureRefitGeomEntry[] | undefined;
    let refitLeafMetaWords: Uint32Array<ArrayBuffer> | undefined;
    let refitEdgeWords: Uint32Array<ArrayBuffer> | undefined;
    if (hasNodeRefit) {
      const rgBytes = refitGeomCount * 20;
      if (cursor + rgBytes + 8 > blockView.byteLength) {
        throw new RangeError('MZFB refit geometry table truncated.');
      }
      refitGeoms = new Array<DecodedFeatureRefitGeomEntry>(refitGeomCount);
      for (let i = 0; i < refitGeomCount; i++) {
        const at = cursor + i * 20;
        const geometry = blockView.getUint32(at, true);
        const childCount = blockView.getUint32(at + 4, true);
        const leafCount = blockView.getUint32(at + 8, true);
        const firstLeaf = blockView.getUint32(at + 12, true);
        const firstEdge = blockView.getUint32(at + 16, true);
        if (firstLeaf + leafCount > totalLeafSlots || firstEdge > totalLeafEdges) {
          throw new RangeError('MZFB refit geometry span out of bounds.');
        }
        refitGeoms[i] = { geometry, childCount, leafCount, firstLeaf, firstEdge };
      }
      cursor += rgBytes;

      const widthVal = blockView.getUint32(cursor, true);
      const refitEdgesEncodedBytes = blockView.getUint32(cursor + 4, true);
      if (widthVal !== 2 && widthVal !== 4) {
        throw new RangeError('Unsupported MZFB refit edge width.');
      }
      refitEdgeWidthBytes = widthVal;
      cursor += 8;

      const metaPadded = align4(refitMetaEncodedBytes);
      const edgePadded = align4(refitEdgesEncodedBytes);
      if (cursor + metaPadded + edgePadded > blockView.byteLength) {
        throw new RangeError('MZFB refit payload truncated.');
      }
      const metaRaw = new Uint8Array(totalLeafSlots * 4);
      MeshoptDecoder.decodeVertexBuffer(
        metaRaw,
        totalLeafSlots,
        4,
        new Uint8Array(blockView.buffer, blockView.byteOffset + cursor, refitMetaEncodedBytes)
      );
      refitLeafMetaWords = new Uint32Array(metaRaw.buffer);
      cursor += metaPadded;

      const edgeWordCount = widthVal === 2 ? Math.ceil(totalLeafEdges / 2) : totalLeafEdges;
      const edgeRaw = new Uint8Array(edgeWordCount * 4);
      MeshoptDecoder.decodeVertexBuffer(
        edgeRaw,
        edgeWordCount,
        4,
        new Uint8Array(blockView.buffer, blockView.byteOffset + cursor, refitEdgesEncodedBytes)
      );
      refitEdgeWords = new Uint32Array(edgeRaw.buffer);
    }

    // Extract localId -> featureId dictionary directly from cached tables[0]/tables[1] (zero extra I/O).
    let featureSet = 0;
    let featureIds: Float64Array<ArrayBuffer> | undefined;
    if (featureCount > 0 && tables[0]!.count > 0 && tables[1]!.count > 0) {
      let globalStart = 0;
      let setCountLocal = tables[1]!.count;
      for (let s = 0; s < tables[0]!.count; s++) {
        const row = tables[0]!.start + s * 32;
        if (file.dir.word(row) === 0) {
          featureSet = s;
          globalStart = file.dir.word(row + 12);
          setCountLocal = file.dir.word(row + 16);
          break;
        }
      }
      featureIds = new Float64Array(new ArrayBuffer(featureCount * 8));
      const limit = Math.min(featureCount, setCountLocal, Math.max(0, tables[1]!.count - globalStart));
      for (let i = 0; i < featureCount; i++) {
        if (i < limit) {
          const at = tables[1]!.start + (globalStart + i) * 24;
          const idBig = file.dir.data.getBigUint64(at, true);
          featureIds[i] = idBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(idBig) : Number.NaN;
        } else {
          featureIds[i] = Number.NaN;
        }
      }
    }

    return {
      version,
      hasFeatureBounds: true,
      hasNodeBounds,
      hasNodeRefit,
      featureCount,
      featureBoundsWords,
      ...(featureIds === undefined ? {} : { featureIds, featureSet }),
      ...(geomMaxHalfWords === undefined ? {} : { geomMaxHalfWords }),
      ...(nodeQuantHeader === undefined ? {} : { nodeQuantHeader }),
      ...(nodeGeoms === undefined ? {} : { nodeGeoms }),
      ...(nodeCentroidWords === undefined ? {} : { nodeCentroidWords }),
      ...(refitEdgeWidthBytes === undefined ? {} : { refitEdgeWidthBytes }),
      ...(refitGeoms === undefined ? {} : { refitGeoms }),
      ...(refitLeafMetaWords === undefined ? {} : { refitLeafMetaWords }),
      ...(refitEdgeWords === undefined ? {} : { refitEdgeWords }),
    };
  }
}
