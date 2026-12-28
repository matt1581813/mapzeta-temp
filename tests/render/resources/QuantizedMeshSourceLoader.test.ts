import assert from 'node:assert/strict';
import { it } from 'node:test';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { readQuantizedMeshProviderOptions } from '../../../src/shared/terrain/QuantizedMesh.js';
import type { QuantizedMeshPreparationRequest } from '../../../src/shared/terrain/QuantizedMesh.js';
import type { FetchRequest } from '../../../src/shared/data/ResourceRequest.js';
import { ResourceRequestError } from '../../../src/shared/data/ResourceRequest.js';
import type { ResourceClient, ResourceOperation } from '../../../src/render/resources/ResourceClient.js';
import { QuantizedMeshSourceLoader } from '../../../src/render/resources/QuantizedMeshSourceLoader.js';
import { decodeQuantizedMesh } from '../../../src/resource/loaders/terrain/decodeQuantizedMesh.js';

function zigZagEncode(n: number): number {
  return (n << 1) ^ (n >> 31);
}

function buildValidTerrainBlob(available?: readonly (readonly { startX: number; startY: number; endX: number; endY: number }[])[]): Blob {
  const us = [0, 32767, 32767, 0];
  const vs = [0, 0, 32767, 32767];
  const hs = [0, 0, 32767, 32767];
  const tris = [0, 1, 2, 0, 2, 3];
  const hwm: number[] = [];
  let highest = 0;
  for (const idx of tris) {
    const code = highest - idx;
    hwm.push(code);
    if (code === 0) {
      highest++;
    }
  }
  const parts: Uint8Array[] = [];
  const header = new ArrayBuffer(92);
  const hdv = new DataView(header);
  hdv.setFloat64(0, 4000000, true);
  hdv.setFloat64(8, 600000, true);
  hdv.setFloat64(16, 4500000, true);
  hdv.setFloat32(24, 100, true);
  hdv.setFloat32(28, 1200, true);
  hdv.setFloat64(56, 20000, true);
  hdv.setUint32(88, 4, true);
  parts.push(new Uint8Array(header));
  for (const arr of [us, vs, hs]) {
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    let prev = 0;
    for (let i = 0; i < 4; i++) {
      dv.setUint16(i * 2, zigZagEncode(arr[i]! - prev), true);
      prev = arr[i]!;
    }
    parts.push(new Uint8Array(buf));
  }
  const triBuf = new ArrayBuffer(4 + hwm.length * 2);
  const tdv = new DataView(triBuf);
  tdv.setUint32(0, 2, true);
  for (let i = 0; i < hwm.length; i++) {
    tdv.setUint16(4 + i * 2, hwm[i]!, true);
  }
  parts.push(new Uint8Array(triBuf));
  for (const edge of [[0, 3], [1, 0], [2, 1], [3, 2]]) {
    const eb = new ArrayBuffer(8);
    const edv = new DataView(eb);
    edv.setUint32(0, 2, true);
    edv.setUint16(4, edge[0]!, true);
    edv.setUint16(6, edge[1]!, true);
    parts.push(new Uint8Array(eb));
  }
  if (available !== undefined) {
    const jsonBytes = new TextEncoder().encode(JSON.stringify({ available }));
    const eb = new Uint8Array(9 + jsonBytes.byteLength);
    const edv = new DataView(eb.buffer);
    edv.setUint8(0, 4);
    edv.setUint32(1, 4 + jsonBytes.byteLength, true);
    edv.setUint32(5, jsonBytes.byteLength, true);
    eb.set(jsonBytes, 9);
    parts.push(eb);
  }
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return new Blob([out]);
}

it('loads layer.json, ingests dynamic metadata availability, persists valid tiles with cacheKey and rejects corrupt payloads', async () => {
  const layerJson = JSON.stringify({
    format: 'quantized-mesh-1.0',
    version: '2.0.0',
    scheme: 'tms',
    projection: 'EPSG:4326',
    extensions: ['octvertexnormals', 'metadata'],
    maxzoom: 12,
    metadataAvailability: 10,
    tiles: ['data/{z}/{x}/{y}.terrain?v={version}'],
  });
  const rootBlob = buildValidTerrainBlob([
    [{ startX: 2, startY: 1, endX: 3, endY: 1 }],
  ]);
  let mode: 'flaky' | 'corrupt' | 'ok' = 'flaky';
  let reqCount = 0;
  let accepted = 0;
  let rejected = 0;
  let released = 0;
  const capturedCacheKeys: string[] = [];
  const capturedUrls: string[] = [];
  const binding = {
    sourceId: 'terrain:qm:test',
    requestOperation(options: { readonly url: string; readonly cacheKey?: string }) {
      reqCount++;
      capturedUrls.push(options.url);
      if (options.cacheKey !== undefined) {
        capturedCacheKeys.push(options.cacheKey);
      }
      if (mode === 'flaky' && reqCount === 1) {
        return {
          id: reqCount,
          promise: Promise.reject(new ResourceRequestError(503)),
          cancel() {},
          setPriority() {},
        };
      }
      const blob = mode === 'corrupt' ? new Blob([new Uint8Array([1, 2, 3, 4])]) : rootBlob;
      return { id: reqCount, promise: Promise.resolve(blob), cancel() {}, setPriority() {} };
    },
    async current() {
      return true;
    },
    accept() {
      accepted++;
    },
    reject() {
      rejected++;
    },
    release() {
      released++;
    },
  };

  let id = 0;
  const resources = {
    resolveRequest(request: FetchRequest) {
      return request;
    },
    fetchPrepared() {
      return { id: ++id, promise: Promise.resolve(layerJson), cancel() {}, setPriority() {} };
    },
    requestQuantizedMesh(req: QuantizedMeshPreparationRequest): ResourceOperation<unknown> {
      const controller = new AbortController();
      return {
        id: ++id,
        promise: decodeQuantizedMesh(req, controller.signal),
        cancel() {
          controller.abort();
        },
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const config = readQuantizedMeshProviderOptions({
    url: 'https://terrain.example/swisstopo/',
  });
  const loader = new QuantizedMeshSourceLoader(resources, config, new GeographicTilingScheme());
  loader.bindPersistentCache(binding as never);

  await loader.initialize();
  assert.equal(loader.isReady, true);
  assert.equal(loader.maximumLevel, 12);
  assert.equal(loader.isTileAvailable(0, 1, 0), true);
  // Before level 0 metadata loads, level 1 is not yet known available
  assert.equal(loader.isTileAvailable(1, 2, 0), false);

  // Load level-0 root (transient 503 retries once, then succeeds and ingests metadata availability)
  const radii = [6378137, 6378137, 6356752.3142451793] as const;
  const mesh = await loader.load({ x: 1, y: 0, level: 0, radii }, 0).promise;
  assert.equal(mesh.surfaceVertexCount, 4);
  assert.equal(reqCount, 2, '1 transient 503 + 1 successful fetch');
  assert.equal(accepted, 1);
  assert.equal(released, 1);
  assert.equal(rejected, 0);
  assert.equal(capturedUrls[1], 'https://terrain.example/swisstopo/data/0/1/0.terrain?v=2.0.0');
  assert.equal(capturedCacheKeys[1], '2.0.0|0/1/0|nm');

  // After level-0 metadata ingestion, level-1 TMS [2..3, 1..1] => XYZ [2..3, 0..0] is now available!
  assert.equal(loader.isTileAvailable(1, 2, 0), true);
  assert.equal(loader.isTileAvailable(1, 3, 0), true);
  assert.equal(loader.canRefineTile({ level: 0, x: 1, y: 0, isDone: true, isFailed: false, upsampledFromParent: false }), true);

  // Corrupt payload must reject cache lease and never accept
  mode = 'corrupt';
  await assert.rejects(loader.load({ x: 2, y: 0, level: 1, radii }, 0).promise);
  assert.equal(accepted, 1);
  assert.equal(rejected, 1);

  loader.destroy();
});
