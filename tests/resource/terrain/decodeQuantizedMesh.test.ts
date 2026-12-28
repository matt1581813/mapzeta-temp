import assert from 'node:assert/strict';
import { it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { decodeQuantizedMesh } from '../../../src/resource/loaders/terrain/decodeQuantizedMesh.js';

function zigZagEncode(n: number): number {
  return (n << 1) ^ (n >> 31);
}

function octEncode(nx: number, ny: number, nz: number): [number, number] {
  const denom = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
  let ox = nx / denom;
  let oy = ny / denom;
  if (nz < 0) {
    const px = ox;
    ox = (1 - Math.abs(oy)) * (px >= 0 ? 1 : -1);
    oy = (1 - Math.abs(px)) * (oy >= 0 ? 1 : -1);
  }
  const toSNorm = (v: number): number => Math.round((Math.max(-1, Math.min(1, v)) * 0.5 + 0.5) * 255);
  return [toSNorm(ox), toSNorm(oy)];
}

/** Build a valid Quantized-Mesh 1.0 binary buffer with ZigZag vertices, HighWaterMark indices and optional extensions. */
function buildSyntheticQuantizedMesh(options: {
  readonly minH: number;
  readonly maxH: number;
  readonly withOctNormals?: boolean;
  readonly withWaterMask?: boolean;
  readonly withMetadata?: boolean;
  readonly triangles?: readonly number[];
}): ArrayBuffer {
  // 5-vertex pyramid:
  // v0=SW(0,0,0), v1=SE(32767,0,0), v2=center peak(16384,16384,32767), v3=NE(32767,32767,0), v4=NW(0,32767,0)
  const us = [0, 32767, 16384, 32767, 0];
  const vs = [0, 0, 16384, 32767, 32767];
  const hs = [0, 0, 32767, 0, 0];
  // 4 CCW triangles around center vertex v2 (default first appearances: 0, 1, 2, 3, 4)
  const tris = options.triangles ?? [0, 1, 2, 1, 3, 2, 3, 4, 2, 4, 0, 2];
  // Deliberately unsorted edge indices to verify canonical edge sorting
  const west = [4, 0];
  const south = [0, 1];
  const east = [1, 3];
  const north = [3, 4];

  // HighWaterMark encode triangles (with 16-bit unsigned wraparound matching Cesium/quantized-mesh-encoder)
  const hwm: number[] = [];
  let highest = 0;
  for (const idx of tris) {
    const code = (highest - idx) & 0xffff;
    hwm.push(code);
    if (code === 0) {
      highest = (highest + 1) & 0xffff;
    }
  }

  const parts: Uint8Array[] = [];
  const push = (bytes: Uint8Array): void => {
    parts.push(bytes);
  };

  // Header (88 bytes) + vertexCount (4 bytes)
  const header = new ArrayBuffer(92);
  const hdv = new DataView(header);
  hdv.setFloat64(0, 4000000, true);
  hdv.setFloat64(8, 600000, true);
  hdv.setFloat64(16, 4500000, true);
  hdv.setFloat32(24, options.minH, true);
  hdv.setFloat32(28, options.maxH, true);
  hdv.setFloat64(32, 4000000, true);
  hdv.setFloat64(40, 600000, true);
  hdv.setFloat64(48, 4500000, true);
  hdv.setFloat64(56, 20000, true);
  hdv.setFloat64(64, 0.7, true);
  hdv.setFloat64(72, 0.1, true);
  hdv.setFloat64(80, 0.7, true);
  hdv.setUint32(88, us.length, true);
  push(new Uint8Array(header));

  // ZigZag-delta u, v, h buffers
  for (const arr of [us, vs, hs]) {
    const buf = new ArrayBuffer(arr.length * 2);
    const dv = new DataView(buf);
    let prev = 0;
    for (let i = 0; i < arr.length; i++) {
      dv.setUint16(i * 2, zigZagEncode(arr[i]! - prev), true);
      prev = arr[i]!;
    }
    push(new Uint8Array(buf));
  }

  // Indices (16-bit aligned)
  const triBuf = new ArrayBuffer(4 + hwm.length * 2);
  const tdv = new DataView(triBuf);
  tdv.setUint32(0, tris.length / 3, true);
  for (let i = 0; i < hwm.length; i++) {
    tdv.setUint16(4 + i * 2, hwm[i]!, true);
  }
  push(new Uint8Array(triBuf));

  // Edges
  for (const edge of [west, south, east, north]) {
    const eb = new ArrayBuffer(4 + edge.length * 2);
    const edv = new DataView(eb);
    edv.setUint32(0, edge.length, true);
    for (let i = 0; i < edge.length; i++) {
      edv.setUint16(4 + i * 2, edge[i]!, true);
    }
    push(new Uint8Array(eb));
  }

  // Extension 1: octvertexnormals (all pointing along +Z)
  if (options.withOctNormals) {
    const [ox, oy] = octEncode(0, 0, 1);
    const eb = new Uint8Array(5 + us.length * 2);
    const edv = new DataView(eb.buffer);
    edv.setUint8(0, 1);
    edv.setUint32(1, us.length * 2, true);
    for (let i = 0; i < us.length; i++) {
      eb[5 + i * 2] = ox;
      eb[5 + i * 2 + 1] = oy;
    }
    push(eb);
  }

  // Extension 2: watermask (1-byte constant water = 255)
  if (options.withWaterMask) {
    const eb = new Uint8Array(6);
    const edv = new DataView(eb.buffer);
    edv.setUint8(0, 2);
    edv.setUint32(1, 1, true);
    eb[5] = 255;
    push(eb);
  }

  // Extension 4: metadata
  if (options.withMetadata) {
    const jsonBytes = new TextEncoder().encode(
      JSON.stringify({
        available: [[{ startX: 20, startY: 10, endX: 21, endY: 11 }]],
        geometricerror: 12.5,
      })
    );
    const eb = new Uint8Array(5 + 4 + jsonBytes.byteLength);
    const edv = new DataView(eb.buffer);
    edv.setUint8(0, 4);
    edv.setUint32(1, 4 + jsonBytes.byteLength, true);
    edv.setUint32(5, jsonBytes.byteLength, true);
    eb.set(jsonBytes, 9);
    push(eb);
  }

  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out.buffer;
}

it('decodes Quantized-Mesh 1.0 binary vertices, HWM indices, sorted edges, skirts, extensions and Layer A heightGrid', async () => {
  const raw = buildSyntheticQuantizedMesh({
    minH: 500,
    maxH: 2500,
    withOctNormals: true,
    withWaterMask: true,
    withMetadata: true,
  });
  const radii = [6378137, 6378137, 6356752.3142451793] as const;
  const result = await decodeQuantizedMesh(
    {
      x: 1068,
      y: 250,
      level: 10,
      radii,
      blob: new Blob([raw]),
      heightGridSize: 17,
      normalMode: 'auto',
    },
    new AbortController().signal
  );

  assert.equal(result.surfaceVertexCount, 5);
  // 5 surface + 8 skirt vertices (2 per edge × 4 edges) = 13 vertices
  assert.equal(result.heights.length, 13);
  assert.equal(result.vertices.length, 13 * 5);
  assert.equal(result.normals.length, 13 * 3);
  // 4 surface triangles + 4 edges × 2 skirt triangles = 12 triangles = 36 indices
  assert.equal(result.indices.length, 36);
  assert.equal(result.minimumHeight, 500);
  assert.equal(result.maximumHeight, 2500);
  assert.ok(Math.abs(result.heights[2]! - 2500) < 0.2, 'center peak decodes to 2500 m');
  assert.ok(Math.abs(result.heights[0]! - 500) < 0.2, 'corner decodes to 500 m');

  // Canonical edge ordering: west S->N (v: 0->1 => [0,4]), south E->W (u: 1->0 => [1,0]),
  // east N->S (v: 1->0 => [3,1]), north W->E (u: 0->1 => [4,3]).
  assert.deepEqual([...result.edges.west], [0, 4]);
  assert.deepEqual([...result.edges.south], [1, 0]);
  assert.deepEqual([...result.edges.east], [3, 1]);
  assert.deepEqual([...result.edges.north], [4, 3]);

  // Oct normals decoded close to (0, 0, 1)
  assert.ok(result.normals !== undefined && result.normals[2]! > 0.99);
  // WaterMask & metadata preserved
  assert.equal(result.waterMask?.length, 1);
  assert.equal(result.waterMask?.[0], 255);
  assert.equal(result.metadata?.geometricError, 12.5);
  assert.equal(result.metadata?.available?.length, 1);
  assert.equal(result.metadata?.available?.[0]?.[0]?.startX, 20);

  // Layer A rasterized heightGrid covers center peak (~2500 m) and corners (~500 m)
  assert.ok(result.heightGrid !== undefined);
  assert.equal(result.heightGrid.width, 17);
  const stride = 17 + result.heightGrid.halo * 2;
  const centerIdx = (8 + result.heightGrid.halo) * stride + (8 + result.heightGrid.halo);
  const cornerIdx = result.heightGrid.halo * stride + result.heightGrid.halo;
  const centerH = result.heightGrid.referenceHeight + result.heightGrid.relativeHeights[centerIdx]!;
  const cornerH = result.heightGrid.referenceHeight + result.heightGrid.relativeHeights[cornerIdx]!;
  assert.ok(Math.abs(centerH - 2500) < 5, `center heightGrid sample=${centerH}`);
  assert.ok(Math.abs(cornerH - 500) < 5, `corner heightGrid sample=${cornerH}`);
});

it('transparently gunzips raw gzip-compressed .terrain buffers and computes fallback ECEF normals when octvertexnormals is absent', async () => {
  const raw = buildSyntheticQuantizedMesh({
    minH: 100,
    maxH: 900,
    withOctNormals: false,
    withWaterMask: false,
    withMetadata: false,
  });
  const gzipped = gzipSync(new Uint8Array(raw));
  const result = await decodeQuantizedMesh(
    {
      x: 1,
      y: 0,
      level: 0,
      radii: [6378137, 6378137, 6356752.3142451793],
      blob: new Blob([gzipped]),
      heightGridSize: 0,
      normalMode: 'auto',
    },
    new AbortController().signal
  );

  assert.equal(result.surfaceVertexCount, 5);
  assert.equal(result.heightGrid, undefined);
  assert.ok(result.normals !== undefined);
  // Fallback ECEF normals must be unit-length
  for (let i = 0; i < result.surfaceVertexCount; i++) {
    const len = Math.hypot(
      result.normals[i * 3]!,
      result.normals[i * 3 + 1]!,
      result.normals[i * 3 + 2]!
    );
    assert.ok(Math.abs(len - 1) < 1e-4, `unit normal length at vertex ${i}: ${len}`);
  }
});

it('supports explicit normalMode="computed" (ignoring embedded octvertexnormals) and normalMode="none" (omitting normals)', async () => {
  // Synthetic tile embeds dummy (0,0,1) octvertexnormals even though the tile sits at equatorial/mid-lat ECEF
  const raw = buildSyntheticQuantizedMesh({
    minH: 500,
    maxH: 2500,
    withOctNormals: true,
  });
  const radii = [6378137, 6378137, 6356752.3142451793] as const;

  const autoRes = await decodeQuantizedMesh(
    { x: 1068, y: 250, level: 10, radii, blob: new Blob([raw]), heightGridSize: 0, normalMode: 'auto' },
    new AbortController().signal
  );
  assert.ok(autoRes.normals !== undefined);
  assert.ok(autoRes.normals[2]! > 0.99, 'auto mode uses embedded octvertexnormals (0,0,1)');

  const computedRes = await decodeQuantizedMesh(
    { x: 1068, y: 250, level: 10, radii, blob: new Blob([raw]), heightGridSize: 0, normalMode: 'computed' },
    new AbortController().signal
  );
  assert.ok(computedRes.normals !== undefined);
  // Computed ECEF normal at tile (1068, 250, 10) (~7.7°E, 46°N) has X > 0.5, NOT (0,0,1)
  assert.ok(computedRes.normals[0]! > 0.4, `computed mode ignores embedded oct normals (nx=${computedRes.normals[0]})`);

  const noneRes = await decodeQuantizedMesh(
    { x: 1068, y: 250, level: 10, radii, blob: new Blob([raw]), heightGridSize: 0, normalMode: 'none' },
    new AbortController().signal
  );
  assert.equal(noneRes.normals, undefined, 'none mode omits terrain normals completely');
});

it('decodes 16-bit modular HighWaterMark wraparound indices produced by non-reordered QM encoders (PDOK AHN4)', async () => {
  // Non-reordered vertex reference sequence: v4 and v2 appear before v0/v1/v3,
  // producing uint16 wraparound codes like (0 - 4) & 0xffff = 65532.
  const nonSequentialTris = [4, 2, 0, 0, 1, 2, 1, 3, 2, 3, 4, 2];
  const raw = buildSyntheticQuantizedMesh({
    minH: 60,
    maxH: 150,
    withOctNormals: false,
    triangles: nonSequentialTris,
  });
  const result = await decodeQuantizedMesh(
    {
      x: 33802,
      y: 25635,
      level: 15,
      radii: [6378137, 6378137, 6356752.3142451793],
      blob: new Blob([raw]),
      heightGridSize: 0,
      normalMode: 'computed',
    },
    new AbortController().signal
  );

  assert.equal(result.surfaceVertexCount, 5);
  assert.deepEqual(
    [...result.indices.subarray(0, nonSequentialTris.length)],
    nonSequentialTris,
    'surface triangle indices decode identically across 16-bit HWM modular wraparound'
  );
});
