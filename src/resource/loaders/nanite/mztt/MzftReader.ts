import { MeshoptDecoder } from '../../../codecs/meshopt/meshopt_decoder.mjs';
import type { FeatureLookup, FeatureIdentity } from '../../../../shared/nanite/NativeStream.js';

const none = 0xffffffff;
const strides = [32, 24, 12, 12, 20, 28, 1];
async function range(
  q: FeatureLookup,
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
function directory(data: DataView, q: FeatureLookup) {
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
  return { word, data, tables, version, find };
}
async function pageData(
  q: FeatureLookup,
  offset: number,
  bytes: number,
  version: number,
  signal: AbortSignal
) {
  const stored = await range(q, offset, bytes, signal);
  if (version === 1) return stored;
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
/** Retains the last clicked directory and decoded ID page, independently of streamed geometry. */
export class MzftReader {
  private last?: {
    token: string;
    url: string;
    total: number;
    length: number;
    dir: ReturnType<typeof directory>;
    page?: { offset: number; data: DataView };
  };
  clear(): void {
    delete this.last;
  }
  async read(q: FeatureLookup, signal: AbortSignal): Promise<FeatureIdentity> {
    let file = this.last;
    if (
      !file ||
      file.token !== q.token ||
      file.url !== q.url ||
      file.total !== q.total ||
      file.length !== q.length
    ) {
      file = {
        token: q.token,
        url: q.url,
        total: q.total,
        length: q.length,
        dir: directory(await range(q, 0, q.length, signal), q),
      };
      this.last = file;
    }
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
}
