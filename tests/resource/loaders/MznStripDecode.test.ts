import test from 'node:test';
import assert from 'node:assert/strict';
import {
  crc32Ieee,
  decodeStripTriangleCpu,
  MZN_CLUSTER_FLAG_FULL_LEAF,
  MZN_CLUSTER_FLAG_RAW_TRIS,
  MZPG_FLAG_STRIP_TRIS,
  MZPG_HEADER_BYTES,
  MZPG_MAGIC,
  MZPG_VERSION,
} from '../../../src/shared/nanite/MznFormat.js';
import {
  decodeAndPrepackMzpgPage,
  decodeMzpgToRawClusters,
} from '../../../src/resource/loaders/nanite/mzn/decodeMzpg.js';
import { MznDecodePool } from '../../../src/resource/loaders/nanite/mzn/MznDecodePool.js';

/** Build a valid raw (codec=0) MZPG v1 page containing one UE 5.9 strip cluster and one raw-tri cluster. */
function buildSyntheticMixedStripMzpg(): Uint8Array {
  // Cluster 0: 4 vertices, 2 triangles (quad strip: tri 0 = [0,1,2] start 3 new verts; tri 1 = [1,2,3] right 1 new vert -> wait: L/R check).
  // Use 2 start triangles: tri 0 (0,1,2: s=1,l=0,w=0 -> 3 new verts 0,1,2), tri 1 (s=1,l=1,w=0 -> 2 refs + 1 new vert 3: ref0 = prev-0 = 2, ref1 = prev-2 = 0 -> [2,0,3] -> canonical [0,3,2]).
  // Verify exact UE5.9 strip words for cluster 0:
  // dword 0: s = 0b11 = 3, l = 0b10 = 2, w = 0b00 = 0
  // ref indices (2 x 5-bit): ref0 = 0 (2 - 0 = 2), ref1 = 2 (2 - 2 = 0) -> bits = (0) | (2 << 5) = 64.
  const c0StripWords = new Uint32Array([
    0, // refPrefixes
    0, // newPrefixes
    3, // s
    2, // l
    0, // w
    64, // 5-bit delta word 0
    0, // guard word 1
  ]);
  // Cluster 1: 3 vertices, 1 raw triangle [0,1,2].
  const c1RawWords = new Uint32Array([0 | (1 << 8) | (2 << 16)]);

  const clusterCount = 2;
  const totalVerts = 7;
  const totalTris = 3;
  const normBits = 8;
  const tocBytes = clusterCount * 24;

  // Streams: pos (u16x4 = 8 B/v), norm (u32 = 4 B/v), tri (raw u32 words: 7 + 1 = 8 words = 32 B)
  const posBytes = totalVerts * 8;
  const normBytes = totalVerts * 4;
  const triBytes = (c0StripWords.length + c1RawWords.length) * 4;
  const payloadBytes = 12 + posBytes + normBytes + triBytes;
  const body = new Uint8Array(tocBytes + payloadBytes);
  const dv = new DataView(body.buffer);

  // Cluster 0 TOC (strip: !RAW_TRIS, triWords = 7 in upper 16 bits)
  dv.setUint16(0, 4, true);
  dv.setUint16(2, 2, true);
  dv.setInt32(4, 0, true);
  dv.setInt32(8, 0, true);
  dv.setInt32(12, 0, true);
  body[16] = 4;
  body[17] = 4;
  body[18] = 4;
  body[19] = 0;
  dv.setUint32(20, MZN_CLUSTER_FLAG_FULL_LEAF | (c0StripWords.length << 16), true);

  // Cluster 1 TOC (raw fallback: RAW_TRIS, triWords = 1 in upper 16 bits)
  dv.setUint16(24, 3, true);
  dv.setUint16(26, 1, true);
  dv.setInt32(28, 10, true);
  dv.setInt32(32, 0, true);
  dv.setInt32(36, 0, true);
  body[40] = 4;
  body[41] = 4;
  body[42] = 4;
  body[43] = 1;
  dv.setUint32(44, MZN_CLUSTER_FLAG_RAW_TRIS | (c1RawWords.length << 16), true);

  let cur = tocBytes;
  dv.setUint32(cur, posBytes, true);
  dv.setUint32(cur + 4, normBytes, true);
  dv.setUint32(cur + 8, triBytes, true);
  cur += 12;

  const posCoords = [
    [0, 0, 0],
    [4, 0, 0],
    [4, 4, 0],
    [0, 4, 0],
    [0, 0, 0],
    [2, 0, 0],
    [0, 2, 0],
  ];
  for (const [x, y, z] of posCoords) {
    dv.setUint16(cur, x!, true);
    dv.setUint16(cur + 2, y!, true);
    dv.setUint16(cur + 4, z!, true);
    dv.setUint16(cur + 6, 0, true);
    cur += 8;
  }
  for (let v = 0; v < totalVerts; v++) {
    dv.setUint32(cur, 127 | (127 << 16), true);
    cur += 4;
  }
  for (const w of c0StripWords) {
    dv.setUint32(cur, w, true);
    cur += 4;
  }
  for (const w of c1RawWords) {
    dv.setUint32(cur, w, true);
    cur += 4;
  }

  const out = new Uint8Array(MZPG_HEADER_BYTES + body.byteLength);
  const hdv = new DataView(out.buffer);
  hdv.setUint32(0, MZPG_MAGIC, true);
  hdv.setUint32(4, MZPG_VERSION, true);
  hdv.setUint32(8, 0, true); // raw codec
  hdv.setUint32(12, MZPG_FLAG_STRIP_TRIS | (normBits << 8), true);
  hdv.setUint32(16, clusterCount, true);
  hdv.setUint32(20, totalVerts, true);
  hdv.setUint32(24, totalTris, true);
  hdv.setFloat32(28, 0.25, true);
  hdv.setFloat32(32, 1 / 65536, true);
  hdv.setUint32(36, tocBytes, true);
  hdv.setUint32(40, payloadBytes, true);
  hdv.setUint32(44, crc32Ieee(body), true);
  out.set(body, MZPG_HEADER_BYTES);
  return out;
}

test('decodeAndPrepackMzpgPage and decodeMzpgToRawClusters decode MZPG_FLAG_STRIP_TRIS mixed strip + raw clusters bit-for-bit', async () => {
  const wire = buildSyntheticMixedStripMzpg();

  const prepacked = await decodeAndPrepackMzpgPage(wire, {
    globalPageId: 7,
    meshIndex: 0,
    localPageIndex: 1,
    fromCache: false,
  });
  assert.equal(prepacked.clusterCount, 2);
  assert.equal(prepacked.chunkCount, 1);

  // Cluster 0 must have FLAG_RAW_TRIS (bit 19 = 4 << 17) CLEARED and decode exact strip triangles from chunkWords!
  const c0Base = prepacked.clusterWordOffset[0]!;
  const c0Hdr0 = prepacked.chunkWords[c0Base]!;
  assert.equal((c0Hdr0 >>> 17) & 4, 0);
  const c0StripBase = c0Base + prepacked.chunkWords[c0Base + 7]!;
  assert.deepEqual(decodeStripTriangleCpu(prepacked.chunkWords, c0StripBase, 2, 0), [0, 1, 2]);
  assert.deepEqual(decodeStripTriangleCpu(prepacked.chunkWords, c0StripBase, 2, 1), [0, 3, 2]);

  // Cluster 1 must have FLAG_RAW_TRIS SET and carry the packed raw tuple!
  const c1Base = prepacked.clusterWordOffset[1]!;
  const c1Hdr0 = prepacked.chunkWords[c1Base]!;
  assert.equal((c1Hdr0 >>> 17) & 4, 4);
  const c1StripBase = c1Base + prepacked.chunkWords[c1Base + 7]!;
  assert.equal(prepacked.chunkWords[c1StripBase], 0 | (1 << 8) | (2 << 16));

  // decodeMzpgToRawClusters must expand both strip and raw clusters cleanly.
  const raw = await decodeMzpgToRawClusters(wire);
  assert.equal(raw.clusters.length, 2);
  assert.deepEqual(Array.from(raw.clusters[0]!.indices), [0, 1, 2, 0, 3, 2]);
  assert.deepEqual(Array.from(raw.clusters[1]!.indices), [0, 1, 2]);
});

test('decodeAndPrepackMzpgPage skips JS CRC-32 by default on hot path while opt-in verifyCrc rejects corruption', async () => {
  const wire = buildSyntheticMixedStripMzpg();
  const badCrc = wire.slice();
  const hdv = new DataView(badCrc.buffer);
  hdv.setUint32(44, (hdv.getUint32(44, true) ^ 0xdeadbeef) >>> 0, true);

  // Hot path (verifyCrc omitted) succeeds without paying JS CRC-32 overhead.
  const fast = await decodeAndPrepackMzpgPage(badCrc, {
    globalPageId: 1,
    meshIndex: 0,
    localPageIndex: 1,
    fromCache: false,
  });
  assert.equal(fast.clusterCount, 2);

  // Explicit opt-in verification still catches CRC-32 mismatch.
  await assert.rejects(
    () =>
      decodeAndPrepackMzpgPage(badCrc, {
        globalPageId: 1,
        meshIndex: 0,
        localPageIndex: 1,
        fromCache: false,
        verifyCrc: true,
      }),
    /CRC-32 mismatch/
  );
});

test('MznDecodePool decodes multi-page batches in order with inline fallback and clean destroy', async () => {
  const wire = buildSyntheticMixedStripMzpg();
  const pool = new MznDecodePool(2);
  try {
    const inputs = [10, 20, 30, 40].map((gid, idx) => {
      const copy = new Uint8Array(new ArrayBuffer(wire.byteLength));
      copy.set(wire);
      return {
        wireBytes: copy,
        globalPageId: gid,
        meshIndex: idx,
        localPageIndex: idx + 1,
        fromCache: idx % 2 === 0,
      };
    });
    const pages = await pool.decodeBatch(inputs);
    assert.deepEqual(
      pages.map((p) => p.globalPageId),
      [10, 20, 30, 40]
    );
    assert.deepEqual(
      pages.map((p) => p.clusterCount),
      [2, 2, 2, 2]
    );
  } finally {
    pool.destroy();
  }
});
