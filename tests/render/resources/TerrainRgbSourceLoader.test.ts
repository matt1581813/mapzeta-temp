import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readFileSync } from 'node:fs';
import { TerrainRgbSourceLoader } from '../../../src/render/resources/TerrainRgbSourceLoader.js';
import { TerrainRgbMeshLoader } from '../../../src/resource/loaders/terrain/TerrainRgbMeshLoader.js';
import { readTerrainRgbConfiguration } from '../../../src/shared/terrain/TerrainRgb.js';
import type { ResourceClient, ResourceOperation } from '../../../src/render/resources/ResourceClient.js';
import type { TerrainRgbPreparationRequest } from '../../../src/shared/terrain/TerrainRgb.js';
import type { FetchRequest } from '../../../src/shared/data/ResourceRequest.js';

it('flips TMS HTTP rows once, reuses source Blobs and still executes the real PNG/mesh producer', async () => {
  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: 'https://fixture.test/{z}/{x}/{y}.png',
    maximumLevel: 4,
    tileSize: 512,
    gridSize: 17,
    heightReference: 'source',
    scheme: 'tms',
  });
  const decoder = new TerrainRgbMeshLoader();
  const blob = new Blob([readFileSync('tests/fixtures/terrainRgb/maplibreAlps12.png')]);
  const urls: string[] = [];
  let id = 0;
  // Only HTTP and the native job transport are replaced; bytes, decoding, sampling and meshing are the actual implementation.
  const resources = {
    resolveRequest(request: FetchRequest) {
      return request;
    },
    fetchPrepared(request: FetchRequest) {
      urls.push(request.url);
      return { id: ++id, promise: Promise.resolve(blob), cancel() {}, setPriority() {} };
    },
    requestTerrainRgb(request: TerrainRgbPreparationRequest): ResourceOperation<unknown> {
      const controller = new AbortController();
      return {
        id: ++id,
        promise: decoder.prepare(request, controller.signal),
        cancel() {
          controller.abort();
        },
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;
  const owner = new TerrainRgbSourceLoader(resources, source);
  const tile = { x: 16, y: 6, level: 4, radii: [6378137, 6378137, 6356752.3142451793] as const };
  const first = await owner.load(tile, 0).promise;
  const second = await owner.load(tile, 0).promise;
  assert.deepEqual(urls.sort(), [
    'https://fixture.test/4/7/8.png',
    'https://fixture.test/4/7/9.png',
    'https://fixture.test/4/8/8.png',
    'https://fixture.test/4/8/9.png',
  ]);
  assert.equal(first.surfaceVertexCount, 289);
  assert.deepEqual(second.vertices, first.vertices);
  assert.notEqual(second.vertices.buffer, first.vertices.buffer);
  owner.destroy();
  assert.throws(() => owner.load(tile, 0), /retired/);
  decoder.destroy();
});

it('persists Terrain-RGB PNGs through SceneResourceCache binding only after valid decode, retries transient errors, and resets on invalidation', async () => {
  const { ResourceRequestError } = await import('../../../src/shared/data/ResourceRequest.js');
  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: 'https://fixture.test/{z}/{x}/{y}.png',
    maximumLevel: 4,
    tileSize: 512,
    gridSize: 17,
    heightReference: 'source',
    scheme: 'xyz',
  });
  const decoder = new TerrainRgbMeshLoader();
  const validBytes = readFileSync('tests/fixtures/terrainRgb/maplibreAlps12.png');
  let mode: 'flaky' | 'corrupt' | '404' | 'ok' = 'flaky';
  let requestCount = 0;
  let accepted = 0;
  let rejected = 0;
  let released = 0;
  const binding = {
    sourceId: 'terrain:test',
    requestOperation(options: { readonly url: string }) {
      requestCount++;
      if (mode === '404') {
        return {
          id: requestCount,
          promise: Promise.reject(new ResourceRequestError(404)),
          cancel() {},
          setPriority() {},
        };
      }
      if (mode === 'flaky' && requestCount === 1) {
        return {
          id: requestCount,
          promise: Promise.reject(new ResourceRequestError(503)),
          cancel() {},
          setPriority() {},
        };
      }
      const blob = mode === 'corrupt' ? new Blob([new Uint8Array([1, 2, 3, 4])]) : new Blob([validBytes]);
      return { id: requestCount, promise: Promise.resolve(blob), cancel() {}, setPriority() {} };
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
    requestTerrainRgb(request: TerrainRgbPreparationRequest): ResourceOperation<unknown> {
      const controller = new AbortController();
      return {
        id: ++id,
        promise: decoder.prepare(request, controller.signal),
        cancel() {
          controller.abort();
        },
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  let invalidatedCalls = 0;
  const owner = new TerrainRgbSourceLoader(resources, source);
  owner.bindPersistentCache(binding as never, () => {
    invalidatedCalls++;
  });
  const tile = { x: 16, y: 6, level: 4, radii: [6378137, 6378137, 6356752.3142451793] as const };

  // 1) Transient 503 retries once and succeeds; all 4 PNG blobs are accepted & released after real decode.
  const mesh = await owner.load(tile, 0).promise;
  assert.equal(mesh.surfaceVertexCount, 289);
  assert.equal(requestCount, 5, '1 transient 503 + 4 successful PNG dependencies');
  assert.equal(accepted, 4);
  assert.equal(released, 4);
  assert.equal(rejected, 0);

  // 2) invalidateCache clears RAM mirror and triggers callback so next load hits cacheBinding again.
  owner.invalidateCache();
  assert.equal(invalidatedCalls, 1);

  // 3) Corrupt PNG fails real decoder and calls reject (never accept).
  mode = 'corrupt';
  const beforeAccepted = accepted;
  await assert.rejects(owner.load(tile, 0).promise);
  assert.equal(accepted, beforeAccepted);
  assert.equal(rejected, 4);

  // 4) Permanent HTTP 404 fails immediately without retry.
  mode = '404';
  const before404 = requestCount;
  await assert.rejects(owner.load(tile, 0).promise, (e: unknown) => e instanceof ResourceRequestError);
  assert.equal(requestCount, before404 + 1);

  owner.destroy();
  decoder.destroy();
});

it('coalesces concurrent tiles sharing in-flight and unsettled PNG URLs into one cache request without leaking leases on partial cancellation', async () => {
  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: 'https://fixture.test/{z}/{x}/{y}.png',
    maximumLevel: 4,
    tileSize: 512,
    gridSize: 17,
    heightReference: 'source',
    scheme: 'xyz',
  });
  const decoder = new TerrainRgbMeshLoader();
  const validBytes = readFileSync('tests/fixtures/terrainRgb/maplibreAlps12.png');
  const requestedUrls: string[] = [];
  const gates = new Map<string, () => void>();
  let accepted = 0;
  let rejected = 0;
  let released = 0;
  let nextReq = 0;
  const binding = {
    sourceId: 'terrain:dedup',
    requestOperation(options: { readonly url: string }) {
      requestedUrls.push(options.url);
      const id = ++nextReq;
      const blob = new Blob([validBytes]);
      const promise = new Promise<Blob>((resolve) => {
        gates.set(options.url, () => resolve(blob));
      });
      return { id, promise, cancel() {}, setPriority() {} };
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
    maximumRequests: 64,
    resolveRequest(request: FetchRequest) {
      return request;
    },
    requestTerrainRgb(request: TerrainRgbPreparationRequest): ResourceOperation<unknown> {
      const controller = new AbortController();
      return {
        id: ++id,
        promise: decoder.prepare(request, controller.signal),
        cancel() {
          controller.abort();
        },
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const owner = new TerrainRgbSourceLoader(resources, source);
  owner.bindPersistentCache(binding as never);
  const tileA = { x: 16, y: 6, level: 4, radii: [6378137, 6378137, 6356752.3142451793] as const };
  const tileB = { x: 16, y: 6, level: 4, radii: [6378137, 6378137, 6356752.3142451793] as const };

  // Start tileA; resolve only its first PNG so tileA sits in the unsettled-write gap waiting on remaining PNGs.
  const opA = owner.load(tileA, 10);
  await Promise.resolve();
  assert.equal(requestedUrls.length, 4, 'parallel fetch requests all 4 distinct PNG dependencies once');
  const firstUrl = requestedUrls[0]!;
  gates.get(firstUrl)!();
  gates.delete(firstUrl);
  await Promise.resolve();

  // Start tileB needing the exact same 4 PNGs (1 already fetched/unsettled + 3 still in-flight).
  const opB = owner.load(tileB, 5);
  await Promise.resolve();
  assert.equal(requestedUrls.length, 4, 'tileB reuses both unsettled and in-flight PNGs with zero duplicate requests');

  // Cancel tileA while tileB still needs the shared PNGs: nothing is rejected and tileB still finishes & persists.
  opA.cancel();
  await assert.rejects(opA.promise, /aborted/i);
  assert.equal(rejected, 0, 'cancelling one consumer must not reject leases still used by another tile');

  for (const releaseGate of gates.values()) {
    releaseGate();
  }
  gates.clear();
  const meshB = await opB.promise;
  assert.equal(meshB.surfaceVertexCount, 289);
  assert.equal(requestedUrls.length, 4);
  assert.equal(accepted, 4);
  assert.equal(released, 4);
  assert.equal(rejected, 0);

  // Subsequent load hits validated RAM LRU directly (0 new cacheBinding requests).
  const meshC = await owner.load(tileB, 0).promise;
  assert.equal(meshC.surfaceVertexCount, 289);
  assert.equal(requestedUrls.length, 4);

  owner.destroy();
  decoder.destroy();
});
