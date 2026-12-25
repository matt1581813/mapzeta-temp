import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MzftReader } from '../../src/resource/loaders/nanite/MzftReader.js';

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

  it('coalesces nearby paged MZFT reads into a single Range fetch while isolating distant spans', async () => {
    // 3 paged records: page 0 at dirLen, page 1 right after (+4KB gap), page 2 distant (+80KB gap).
    const dirLen = 56 + 32 + 24 + 3 * 20;
    const payloadAOff = dirLen;
    const payloadLen = 4 + 16; // 1 constant cluster record
    const payloadBOff = payloadAOff + payloadLen + 4096;
    const payloadCOff = payloadBOff + payloadLen + 80 * 1024;
    const total = payloadCOff + payloadLen;
    const buf = new ArrayBuffer(total);
    const dv = new DataView(buf);
    const setU32 = (at: number, v: number) => dv.setUint32(at, v, true);

    setU32(0, 0x54465a4d);
    setU32(4, 1);
    setU32(8, total);
    setU32(12, dirLen);
    setU32(16, 1);
    setU32(20, 1);
    setU32(32, 3);

    let off = 56;
    setU32(off + 16, 1);
    off += 32;
    dv.setBigUint64(off, 42n, true);
    setU32(off + 8, 0xffffffff);
    setU32(off + 12, 0xffffffff);
    setU32(off + 16, 0xffffffff);
    setU32(off + 20, 0xffffffff);
    off += 24;

    const records = [
      [1, 0, payloadAOff, 11],
      [1, 1, payloadBOff, 22],
      [1, 2, payloadCOff, 33],
    ] as const;
    for (const [geom, pg, pOff] of records) {
      setU32(off, geom);
      setU32(off + 4, pg);
      setU32(off + 8, 0);
      setU32(off + 12, pOff);
      setU32(off + 16, payloadLen);
      off += 20;
    }
    assert.equal(off, dirLen);
    for (const [, , pOff, tag] of records) {
      setU32(pOff, 1);
      setU32(pOff + 4, 0);
      setU32(pOff + 8, 2);
      setU32(pOff + 12, 0);
      setU32(pOff + 16, tag);
    }

    const raw = new Uint8Array(buf);
    const ranges: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      ranges.push(rangeHeader);
      const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      assert.ok(m);
      const start = Number(m[1]);
      const end = Number(m[2]);
      return new Response(raw.slice(start, end + 1), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${raw.byteLength}` },
      });
    }) as typeof fetch;

    try {
      const reader = new MzftReader();
      const desc = {
        token: 'mzft-coalesce-1',
        url: 'https://example.test/coalesce.mzft',
        total,
        length: dirLen,
      };
      const pages = await reader.readPages(
        {
          action: 'readFeaturePages',
          ...desc,
          // Deliberately pass out of file-offset order.
          pages: [
            { geometry: 1, page: 2, set: 0 },
            { geometry: 1, page: 0, set: 0 },
            { geometry: 1, page: 1, set: 0 },
          ],
        },
        new AbortController().signal
      );
      // 1 fetch for directory + 1 coalesced fetch for (page 0 + page 1) + 1 fetch for distant page 2 = 3 total.
      assert.equal(ranges.length, 3);
      assert.equal(pages.length, 3);
      assert.equal(new DataView(pages[0]!.bytes!).getUint32(16, true), 33);
      assert.equal(new DataView(pages[1]!.bytes!).getUint32(16, true), 11);
      assert.equal(new DataView(pages[2]!.bytes!).getUint32(16, true), 22);
      assert.notEqual(pages[0]!.bytes, pages[1]!.bytes);
      assert.notEqual(pages[1]!.bytes, pages[2]!.bytes);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('decodes MZFT v3 MZFB precomputed feature & node centroid bounds and degrades cleanly on v1', async () => {
    // 1. v1 file returns hasFeatureBounds=false without issuing extra fetches.
    const v1Raw = buildSyntheticMzftV1();
    const v1DirLen = new DataView(v1Raw.buffer).getUint32(12, true);
    const origFetch = globalThis.fetch;
    const mockRangeFetch = (raw: Uint8Array, log?: string[]) =>
      (async (_url: string | URL | Request, init?: RequestInit) => {
        const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
        log?.push(rangeHeader);
        const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        return new Response(raw.slice(start, end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${raw.byteLength}` },
        });
      }) as typeof fetch;

    try {
      const reader = new MzftReader();
      const rangesV1: string[] = [];
      globalThis.fetch = mockRangeFetch(v1Raw, rangesV1);
      const b1 = await reader.readBounds(
        {
          action: 'readFeatureBounds',
          token: 'mzft-v1-bounds',
          url: 'https://example.test/v1.mzft',
          total: v1Raw.byteLength,
          length: v1DirLen,
        },
        new AbortController().signal
      );
      assert.equal(b1.version, 1);
      assert.equal(b1.hasFeatureBounds, false);
      assert.equal(b1.hasNodeBounds, false);
      assert.equal(rangesV1.length, 1);

      // 2. Construct valid MZFT v3 binary with Meshopt-compressed feature bounds (2 features) + 1 geomHalf + 1 nodeGeom (4 children).
      const featEncoded = new Uint8Array([
        161, 187, 187, 238, 187, 0, 1, 0, 1, 0, 1, 0, 2, 0, 255, 0, 127, 0, 7, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 255, 255, 0, 128, 0, 64, 3, 0, 0, 0, 1, 1, 0, 1,
      ]);
      const nodeEncoded = new Uint8Array([
        161, 251, 255, 255, 0, 201, 0, 0, 0, 145, 0, 0, 0, 1, 0, 0, 0, 89, 0, 0, 0, 3, 0, 0, 0, 224, 0, 0, 0,
        1, 0, 0, 0, 24, 0, 0, 0, 1, 0, 0, 0, 175, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 200, 0,
        44, 1, 144, 1, 244, 1, 88, 2, 1, 0, 0,
      ]);
      const align4 = (n: number) => (n + 3) & ~3;
      const featPadded = align4(featEncoded.byteLength);
      const nodePadded = align4(nodeEncoded.byteLength);
      const dirLen = 64 + 32 + 2 * 24; // 1 set + 2 dict entries
      const boundsOffset = align4(dirLen);
      const boundsBytes = 48 + 28 + featPadded + 16 + 12 + 24 + nodePadded;
      const total = boundsOffset + boundsBytes;
      const v3 = new Uint8Array(total);
      const dv = new DataView(v3.buffer);
      dv.setUint32(0, 0x54465a4d, true);
      dv.setUint32(4, 3, true);
      dv.setUint32(8, total, true);
      dv.setUint32(12, dirLen, true);
      dv.setUint32(16, 1, true); // 1 set
      dv.setUint32(20, 2, true); // 2 dict
      dv.setUint32(52, 3, true); // v3Flags: bit0=featureBounds, bit1=nodeBounds
      dv.setUint32(56, boundsOffset, true);
      dv.setUint32(60, boundsBytes, true);
      // Table 0: 1 set (kind=0, globalStart=0, count=2)
      dv.setUint32(64 + 16, 2, true);
      // MZFB header
      let at = boundsOffset;
      dv.setUint32(at, 0x42465a4d, true);
      dv.setUint32(at + 4, 1, true);
      dv.setUint32(at + 8, 2, true); // featureCount
      dv.setUint32(at + 12, featEncoded.byteLength, true);
      dv.setUint32(at + 16, 1, true); // geomHalfCount
      dv.setUint32(at + 20, 1, true); // nodeGeomCount
      dv.setUint32(at + 24, 4, true); // totalNodeRecords
      dv.setUint32(at + 28, nodeEncoded.byteLength, true);
      // 28B feat quant header: orig=(-10,-20,-30), scale=(1/65535 * 100, 1/65535 * 200, 1/65535 * 400)
      dv.setFloat32(at + 48, -10, true);
      dv.setFloat32(at + 52, -20, true);
      dv.setFloat32(at + 56, -30, true);
      dv.setFloat32(at + 60, 100 / 65535, true);
      dv.setFloat32(at + 64, 200 / 65535, true);
      dv.setFloat32(at + 68, 400 / 65535, true);
      v3.set(featEncoded, at + 76);
      at += 76 + featPadded;
      // geomHalf entry: geom=7, hx=1.5, hy=2.5, hz=3.5
      dv.setUint32(at, 7, true);
      dv.setFloat32(at + 4, 1.5, true);
      dv.setFloat32(at + 8, 2.5, true);
      dv.setFloat32(at + 12, 3.5, true);
      at += 16;
      // nodeGeomTable: geom=7, childCount=4, startRecord=0
      dv.setUint32(at, 7, true);
      dv.setUint32(at + 4, 4, true);
      dv.setUint32(at + 8, 0, true);
      at += 12;
      // nodeQuantHeader: orig=(1,2,3), scale=(0.01,0.02,0.03)
      dv.setFloat32(at, 1, true);
      dv.setFloat32(at + 4, 2, true);
      dv.setFloat32(at + 8, 3, true);
      dv.setFloat32(at + 12, 0.01, true);
      dv.setFloat32(at + 16, 0.02, true);
      dv.setFloat32(at + 20, 0.03, true);
      at += 24;
      v3.set(nodeEncoded, at);

      const rangesV3: string[] = [];
      globalThis.fetch = mockRangeFetch(v3, rangesV3);
      const b3 = await reader.readBounds(
        {
          action: 'readFeatureBounds',
          token: 'mzft-v3-bounds',
          url: 'https://example.test/v3.mzft',
          total,
          length: dirLen,
        },
        new AbortController().signal
      );
      assert.equal(rangesV3.length, 2); // 1 directory + 1 bounds block
      assert.equal(b3.version, 3);
      assert.equal(b3.hasFeatureBounds, true);
      assert.equal(b3.hasNodeBounds, true);
      assert.equal(b3.featureCount, 2);
      assert.ok(b3.featureBoundsWords);
      assert.equal(b3.featureBoundsWords[6], 3); // repComp
      assert.equal(b3.featureBoundsWords[7], 2); // locked flag
      assert.equal(b3.featureBoundsWords[15], 0); // feature 1 empty
      // Decode orderedU32 back to float32 for feature 0
      const orderedToFloat = (o: number) => {
        const u = (o & 0x80000000) !== 0 ? o & 0x7fffffff : ~o >>> 0;
        const tmp = new Uint32Array([u]);
        return new Float32Array(tmp.buffer)[0]!;
      };
      assert.ok(Math.abs(orderedToFloat(b3.featureBoundsWords[0]!) - -10) < 1e-4);
      assert.ok(Math.abs(orderedToFloat(b3.featureBoundsWords[3]!) - 90) < 1e-3);
      assert.ok(Math.abs(orderedToFloat(b3.featureBoundsWords[4]!) - 80.0015) < 1e-2);
      assert.ok(b3.geomMaxHalfWords && b3.geomMaxHalfWords[0] === 7);
      const ghF = new Float32Array(b3.geomMaxHalfWords.buffer);
      assert.equal(ghF[1], 1.5);
      assert.equal(ghF[2], 2.5);
      assert.equal(ghF[3], 3.5);
      assert.equal(b3.nodeGeoms?.length, 1);
      assert.equal(b3.nodeGeoms?.[0]?.geometry, 7);
      assert.equal(b3.nodeGeoms?.[0]?.childCount, 4);
      assert.ok(b3.nodeCentroidWords && b3.nodeCentroidWords.length === 12);
      // Child 0 packed u16s: [100, 200, 300, 400, 500, 600]
      assert.equal(b3.nodeCentroidWords[0]! & 0xffff, 100);
      assert.equal(b3.nodeCentroidWords[0]! >>> 16, 200);
      assert.equal(b3.nodeCentroidWords[1]! & 0xffff, 300);
      assert.equal(b3.nodeCentroidWords[1]! >>> 16, 400);
      assert.equal(b3.nodeCentroidWords[2]! & 0xffff, 500);
      assert.equal(b3.nodeCentroidWords[2]! >>> 16, 600);

      // 3. Concurrent directory fetch deduplication + MZFT v3Flags=5 (Plan A + GPU Refit leafMeta & dual-u16 edges).
      const metaEncoded = new Uint8Array([
        161, 235, 0, 4, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0,
      ]);
      const edgeEncoded = new Uint8Array([
        161, 187, 0, 4, 0, 13, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 7, 0, 0,
      ]);
      const metaPadded = align4(metaEncoded.byteLength);
      const edgePadded = align4(edgeEncoded.byteLength);
      const rBoundsBytes = 48 + 28 + featPadded + 16 + 20 + 8 + metaPadded + edgePadded;
      const rTotal = boundsOffset + rBoundsBytes;
      const v3Refit = new Uint8Array(rTotal);
      const rdv = new DataView(v3Refit.buffer);
      rdv.setUint32(0, 0x54465a4d, true);
      rdv.setUint32(4, 3, true);
      rdv.setUint32(8, rTotal, true);
      rdv.setUint32(12, dirLen, true);
      rdv.setUint32(16, 1, true);
      rdv.setUint32(20, 2, true);
      rdv.setUint32(52, 5, true); // v3Flags: bit0=featureBounds, bit2=nodeRefit
      rdv.setUint32(56, boundsOffset, true);
      rdv.setUint32(60, rBoundsBytes, true);
      rdv.setUint32(64 + 16, 2, true);
      let rat = boundsOffset;
      rdv.setUint32(rat, 0x42465a4d, true);
      rdv.setUint32(rat + 4, 1, true);
      rdv.setUint32(rat + 8, 2, true); // featureCount
      rdv.setUint32(rat + 12, featEncoded.byteLength, true);
      rdv.setUint32(rat + 16, 1, true); // geomHalfCount
      rdv.setUint32(rat + 32, 1, true); // refitGeomCount
      rdv.setUint32(rat + 36, 2, true); // totalLeafSlots
      rdv.setUint32(rat + 40, 3, true); // totalLeafEdges
      rdv.setUint32(rat + 44, metaEncoded.byteLength, true);
      rdv.setFloat32(rat + 48, -10, true);
      rdv.setFloat32(rat + 52, -20, true);
      rdv.setFloat32(rat + 56, -30, true);
      rdv.setFloat32(rat + 60, 100 / 65535, true);
      rdv.setFloat32(rat + 64, 200 / 65535, true);
      rdv.setFloat32(rat + 68, 400 / 65535, true);
      v3Refit.set(featEncoded, rat + 76);
      rat += 76 + featPadded;
      rdv.setUint32(rat, 7, true);
      rdv.setFloat32(rat + 4, 1.5, true);
      rdv.setFloat32(rat + 8, 2.5, true);
      rdv.setFloat32(rat + 12, 3.5, true);
      rat += 16;
      // refitGeomTable (20 B): geom=7, childCount=4, leafCount=2, firstLeaf=0, firstEdge=0
      rdv.setUint32(rat, 7, true);
      rdv.setUint32(rat + 4, 4, true);
      rdv.setUint32(rat + 8, 2, true);
      rdv.setUint32(rat + 12, 0, true);
      rdv.setUint32(rat + 16, 0, true);
      rat += 20;
      // refitEdgeHdr (8 B): width=2, edgeEncodedBytes
      rdv.setUint32(rat, 2, true);
      rdv.setUint32(rat + 4, edgeEncoded.byteLength, true);
      rat += 8;
      v3Refit.set(metaEncoded, rat);
      rat += metaPadded;
      v3Refit.set(edgeEncoded, rat);

      const rangesRefit: string[] = [];
      globalThis.fetch = mockRangeFetch(v3Refit, rangesRefit);
      const refitDesc = {
        token: 'mzft-v3-refit-dedup',
        url: 'https://example.test/v3-refit.mzft',
        total: rTotal,
        length: dirLen,
      };
      const [targets, bRefit] = await Promise.all([
        reader.resolveTargets(
          { action: 'resolveFeatureTargets', ...refitDesc, queries: [{ kind: 'all' }] },
          new AbortController().signal
        ),
        reader.readBounds({ action: 'readFeatureBounds', ...refitDesc }, new AbortController().signal),
      ]);
      // Concurrent directory fetch must be deduplicated into 1 directory fetch + 1 MZFB fetch = 2 total!
      assert.equal(
        rangesRefit.length,
        2,
        `expected 2 Range fetches (deduped dir + MZFB), got ${rangesRefit.length}`
      );
      assert.equal(targets.length, 1);
      assert.equal(bRefit.hasFeatureBounds, true);
      assert.equal(bRefit.hasNodeBounds, false);
      assert.equal(bRefit.hasNodeRefit, true);
      assert.equal(bRefit.refitEdgeWidthBytes, 2);
      assert.equal(bRefit.refitGeoms?.length, 1);
      assert.deepEqual(bRefit.refitGeoms?.[0], {
        geometry: 7,
        childCount: 4,
        leafCount: 2,
        firstLeaf: 0,
        firstEdge: 0,
      });
      assert.deepEqual(Array.from(bRefit.refitLeafMetaWords ?? []), [
        (0 | (2 << 24)) >>> 0,
        (2 | (1 << 24)) >>> 0,
      ]);
      assert.deepEqual(Array.from(bRefit.refitEdgeWords ?? []), [(3 | (7 << 16)) >>> 0, 5]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
