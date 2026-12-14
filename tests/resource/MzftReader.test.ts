import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MzftReader } from '../../src/resource/loaders/nanite/mztt/MzftReader.js';

/** Build a synthetic MZFT v1 binary buffer with geometry-constant + paged cluster tables. */
function buildSyntheticMzftV1(): Uint8Array {
  // table[0]: 1 set (kind=0 geometry, globalStart=0, count=3) -> 32 B
  // table[1]: 3 features (24 B each) -> 72 B
  // table[2]: 0 inst binds
  // table[3]: 1 geom constant bind (geom=10, set=0, localId=2) -> 12 B
  // table[4]: 1 page record (geom=20, page=0, set=0) -> 20 B
  // table[5..6]: 0
  const dirLen = 56 + 32 + 72 + 12 + 20;
  // Page payload (v1: 16B cluster header stride, u32 elements):
  // 2 clusters:
  //   cluster 0: triCount=4, mode=0 (constant), base=0
  //   cluster 1: triCount=2, mode=1 (per-tri u32), base=36 -> [1, 0]
  const pagePayloadLen = 4 + 2 * 16 + 2 * 4;
  const total = dirLen + pagePayloadLen;
  const buf = new ArrayBuffer(total);
  const dv = new DataView(buf);
  const setU32 = (at: number, v: number) => dv.setUint32(at, v, true);

  setU32(0, 0x54465a4d); // MZFT
  setU32(4, 1); // version 1
  setU32(8, total);
  setU32(12, dirLen);
  setU32(16, 1); // table[0] sets
  setU32(20, 3); // table[1] dict
  setU32(24, 0); // table[2] inst
  setU32(28, 1); // table[3] geom const
  setU32(32, 1); // table[4] pages
  setU32(36, 0);
  setU32(40, 0);

  let off = 56;
  // table[0]
  setU32(off + 0, 0); // kind=0
  setU32(off + 12, 0); // globalStart
  setU32(off + 16, 3); // count
  off += 32;

  // table[1]: 3 entries: (fid=100, mesh=5, prim=0), (fid=101, mesh=5, prim=1), (fid=200, mesh=6, prim=0)
  const dict = [
    [100n, 5, 0],
    [101n, 5, 1],
    [200n, 6, 0],
  ] as const;
  for (const [fid, mesh, prim] of dict) {
    dv.setBigUint64(off, fid, true);
    setU32(off + 8, mesh);
    setU32(off + 12, prim);
    setU32(off + 16, 0xffffffff);
    setU32(off + 20, 0xffffffff);
    off += 24;
  }

  // table[3]: geom=10, set=0, localId=2
  setU32(off + 0, 10);
  setU32(off + 4, 0);
  setU32(off + 8, 2);
  off += 12;

  // table[4]: geom=20, page=0, set=0, fileOffset=dirLen, byteLength=pagePayloadLen
  setU32(off + 0, 20);
  setU32(off + 4, 0);
  setU32(off + 8, 0);
  setU32(off + 12, dirLen);
  setU32(off + 16, pagePayloadLen);
  off += 20;
  assert.equal(off, dirLen);

  // Page payload
  setU32(off, 2); // 2 clusters
  // cluster 0: id=0, triCount=4, mode=0, base=0
  setU32(off + 4, 0);
  setU32(off + 8, 4);
  setU32(off + 12, 0);
  setU32(off + 16, 0);
  // cluster 1: id=1, triCount=2, mode=1, base=36
  setU32(off + 20, 1);
  setU32(off + 24, 2);
  setU32(off + 28, 1);
  setU32(off + 32, 36);
  // tri ids for cluster 1: tri0 -> 1, tri1 -> 0
  setU32(off + 36, 1);
  setU32(off + 40, 0);

  return new Uint8Array(buf);
}

describe('MzftReader target resolution and batch page decoding', () => {
  it('resolves featureId and sourceMesh/sourcePrimitive targets and decodes pages with isolated buffers', async () => {
    const raw = buildSyntheticMzftV1();
    const dirLen = new DataView(raw.buffer).getUint32(12, true);
    let fetches = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      fetches++;
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      assert.ok(m, `unexpected Range header: ${rangeHeader}`);
      const start = Number(m[1]);
      const end = Number(m[2]);
      const slice = raw.slice(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${raw.byteLength}` },
      });
    }) as typeof fetch;

    try {
      const reader = new MzftReader();
      const desc = {
        token: 'mzft-test-1',
        url: 'https://example.test/tile.mzft',
        total: raw.byteLength,
        length: dirLen,
      };
      const ac = new AbortController();

      // 1. Resolve by featureId & sourceMesh+sourcePrimitive
      const res = await reader.resolveTargets(
        {
          action: 'resolveFeatureTargets',
          ...desc,
          queries: [
            { kind: 'feature', featureId: 101 },
            { kind: 'feature', featureId: 200 },
            { kind: 'primitive', sourceMesh: 5, sourcePrimitive: 0 },
            { kind: 'feature', featureId: 9999 },
          ],
        },
        ac.signal
      );
      assert.equal(fetches, 1); // directory fetched once and cached
      assert.equal(res.length, 4);
      assert.equal(res[0]!.matches[0]!.localId, 1);
      assert.deepEqual(res[0]!.matches[0]!.pagedGeometries, [20]);
      assert.equal(res[1]!.matches[0]!.localId, 2);
      assert.deepEqual(res[1]!.matches[0]!.constantGeometries, [10]);
      assert.equal(res[2]!.matches[0]!.localId, 0);
      assert.equal(res[3]!.matches.length, 0);

      // 2. Batch read paged + geometry-constant pages
      const pages = await reader.readPages(
        {
          action: 'readFeaturePages',
          ...desc,
          pages: [
            { geometry: 20, page: 0, set: 0 },
            { geometry: 10, page: 0, set: 0 },
          ],
        },
        ac.signal
      );
      assert.equal(pages.length, 2);
      assert.ok(pages[0]!.bytes instanceof ArrayBuffer);
      assert.equal(pages[0]!.version, 1);
      assert.equal(pages[0]!.localCount, 3);
      assert.equal(new DataView(pages[0]!.bytes).getUint32(0, true), 2);
      assert.equal(pages[1]!.bytes, undefined);
      assert.equal(pages[1]!.constantLocalId, 2);

      // 3. Regular click lookup still works on cached directory
      const pick = await reader.read(
        {
          action: 'pickFeature',
          ...desc,
          component: 0,
          geometry: 20,
          page: 0,
          cluster: 1,
          triangle: 0,
          vertex: 0,
        },
        ac.signal
      );
      assert.equal(pick.featureId, 101);
      assert.equal(pick.sourceMesh, 5);
      assert.equal(pick.sourcePrimitive, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
