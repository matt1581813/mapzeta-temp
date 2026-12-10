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
