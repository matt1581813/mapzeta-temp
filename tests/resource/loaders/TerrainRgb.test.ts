import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { it } from 'node:test';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { decodeTerrainRgbPng } from '../../../src/resource/loaders/terrain/decodeTerrainRgbPng.js';
import { createTerrainRgbMesh } from '../../../src/resource/loaders/terrain/createTerrainRgbMesh.js';
import { TerrainRgbMeshLoader } from '../../../src/resource/loaders/terrain/TerrainRgbMeshLoader.js';
import {
  readTerrainRgbConfiguration,
  readTerrainRgbMesh,
  planTerrainRgbTile,
  estimateTerrainRgbGeometricError,
} from '../../../src/shared/terrain/TerrainRgb.js';
import {
  TERRARIUM_TERRAIN_RGB_ENCODING,
  MILLIMETER_TERRAIN_RGB_ENCODING,
  encodeRgb24Height,
  encodeRgba32Height,
  readTerrainHeightEncoding,
} from '../../../src/shared/terrain/TerrainHeightEncoding.js';
import { Cartesian3, Ellipsoid } from '@cesium/core';

/** Build an actual lossless PNG fixture; the production parser receives encoded bytes, not a mocked decoder. */
function _png(size: number, height: number, alpha = 255): Blob {
  const chunks: Buffer[] = [];
  /** Encode CRC-checked fixture chunks, independently of the product decoder. */
  const chunk = (name: string, data: Buffer): void => {
    const type = Buffer.from(name);
    const body = Buffer.concat([type, data]);
    let crc = 0xffffffff;
    for (const b of body) {
      crc ^= b;
      for (let i = 0; i < 8; i++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    const head = Buffer.alloc(4);
    const tail = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    chunks.push(head, body, tail);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  chunk('IHDR', header);
  const gamma = Buffer.alloc(4);
  gamma.writeUInt32BE(45455);
  chunk('gAMA', gamma);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const v = Math.round((height + 10000) * 10);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = v >>> 16;
      raw[o + 1] = (v >>> 8) & 255;
      raw[o + 2] = v & 255;
      raw[o + 3] = alpha;
    }
  }
  chunk('IDAT', deflateSync(raw));
  chunk('IEND', Buffer.alloc(0));
  return new Blob([Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ...chunks])]);
}

it('decodes the frozen real 512px RGB sample without color conversion', async () => {
  const raster = await decodeTerrainRgbPng(
    new Blob([readFileSync('tests/fixtures/terrainRgb/maplibreAlps12.png')]),
    512
  );
  assert.equal(raster.width, 512);
  assert.equal(raster.heights[256 * 512 + 256], 751);
  assert.ok(Math.min(...raster.heights.subarray(0, 512)) >= 564);
});
it('preserves numeric PNG channels despite gAMA and retains NoData instead of inventing zero height', async () => {
  for (const h of [-432.1, 0, 1234.5]) {
    const raster = await decodeTerrainRgbPng(_png(8, h), 8);
    assert.ok(Math.abs(raster.heights[0]! - h) < 0.0001);
  }
  const raster = await decodeTerrainRgbPng(_png(8, 100, 0), 8);
  assert.ok(Number.isNaN(raster.heights[0]!));
});
it('rejects malformed dimensions, CRC and truncated compressed payloads at the decoder boundary', async () => {
  const png = _png(8, 100);
  await assert.rejects(decodeTerrainRgbPng(png, 16));
  const bytes = new Uint8Array(await png.arrayBuffer());
  bytes[29] = bytes[29]! ^ 1;
  await assert.rejects(decodeTerrainRgbPng(new Blob([bytes]), 8));
  await assert.rejects(decodeTerrainRgbPng(png.slice(0, png.size - 8), 8));
});
it('captures source creation options and rejects unknown formats or unstable grid layouts', () => {
  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: 'https://example.test/{z}/{x}/{y}.png',
    maximumLevel: 12,
    tileSize: 512,
    heightReference: 'source',
  });
  assert.equal(source.gridSize, 65);
  for (const patch of [
    { encoding: 'terrarium' },
    { gridSize: 64 },
    { maximumLevel: -1 },
    { tileSize: 0 },
    { tileSize: '512' },
  ]) {
    assert.throws(() => readTerrainRgbConfiguration({ ...source, ...patch }));
  }
});
it('plans bounded, deduplicated global pixel-center halo dependencies including poles and date line', () => {
  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: '/{z}/{x}/{y}.png',
    maximumLevel: 12,
    tileSize: 8,
    heightReference: 'ellipsoid',
  });
  for (const a of [
    { x: 0, y: 0, level: 0 },
    { x: 0, y: 0, level: 12 },
    { x: 8191, y: 2000, level: 12 },
  ]) {
    const p = planTerrainRgbTile(a, source);
    assert.ok(p.tiles.length <= 16);
    assert.equal(new Set(p.tiles.map((t) => `${t.x}/${t.y}`)).size, p.tiles.length);
    assert.ok(
      p.tiles.every((t) => t.x >= 0 && t.y >= 0 && t.x < 2 ** p.sourceLevel && t.y < 2 ** p.sourceLevel)
    );
  }
});
it('prepares real relief, outward normals and identical shared-edge samples from the same source field', async () => {
  const config = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: '/{z}/{x}/{y}.png',
    maximumLevel: 4,
    tileSize: 8,
    gridSize: 17,
    heightReference: 'ellipsoid',
  });
  const meshes = [];
  for (const tile of [
    { x: 16, y: 7, level: 4 },
    { x: 17, y: 7, level: 4 },
  ]) {
    const plan = planTerrainRgbTile(tile, config);
    const rasters = await Promise.all(
      plan.tiles.map(async (address) => ({
        ...address,
        ...(await decodeTerrainRgbPng(_png(8, 1234.5), 8)),
      }))
    );
    meshes.push(
      createTerrainRgbMesh(
        { ...tile, radii: [6378137, 6378137, 6356752.3142451793], source: config, plan },
        rasters
      )
    );
  }
  const [a, b] = meshes;
  assert.equal(a!.surfaceVertexCount, 289);
  assert.ok(Math.abs(a!.minimumHeight - 1234.5) < 0.001);
  for (let row = 0; row < 17; row++) {
    const ia = row * 17 + 16;
    const ib = row * 17;
    for (let axis = 0; axis < 3; axis++) {
      assert.ok(
        Math.abs(
          a!.vertices[ia * 5 + axis]! + a!.center[axis]! - b!.vertices[ib * 5 + axis]! - b!.center[axis]!
        ) <=
          Math.max(Math.abs(a!.vertices[ia * 5 + axis]!), Math.abs(b!.vertices[ib * 5 + axis]!)) * 2 ** -23
      );
      assert.ok(Math.abs(a!.normals[ia * 3 + axis]! - b!.normals[ib * 3 + axis]!) < 1e-6);
    }
  }
  const p = new Cartesian3(a!.vertices[85]!, a!.vertices[86]!, a!.vertices[87]!);
  Cartesian3.add(p, new Cartesian3(...a!.center), p);
  const n = Ellipsoid.WGS84.geodeticSurfaceNormal(p);
  assert.ok(Cartesian3.dot(n, new Cartesian3(a!.normals[51]!, a!.normals[52]!, a!.normals[53]!)) > 0.999);
});

it('retains original Cesium heightmap quality/error semantics for the actual generated grid', () => {
  const context = {
    TerrainProvider: {} as {
      getEstimatedLevelZeroGeometricErrorForAHeightmap: (
        ellipsoid: Ellipsoid,
        width: number,
        roots: number
      ) => number;
    },
  };
  runInNewContext(readFileSync('tests/fixtures/terrainRgb/heightmapErrorReference.js', 'utf8'), context);
  for (const size of [17, 33, 65, 129]) {
    for (const level of [0, 4, 12, 28]) {
      assert.equal(
        estimateTerrainRgbGeometricError(Ellipsoid.WGS84.maximumRadius, size, level),
        context.TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(Ellipsoid.WGS84, size, 2) /
          2 ** level
      );
    }
  }
});

it('builds a real nonflat DEM with unit slope normals and the default 65-vertex topology', async () => {
  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: '/{z}/{x}/{y}.png',
    maximumLevel: 12,
    tileSize: 512,
    heightReference: 'source',
  });
  const level = 14;
  const x = Math.floor(((11.3818359375 + 180) / 360) * 2 ** (level + 1));
  const y = Math.floor(((90 - 47.249406957888446) / 180) * 2 ** level);
  const plan = planTerrainRgbTile({ x, y, level }, source);
  assert.equal(plan.tiles.length, 1);
  assert.deepEqual(plan.tiles[0], { x: 2177, y: 1436 });
  const raster = await decodeTerrainRgbPng(
    new Blob([readFileSync('tests/fixtures/terrainRgb/maplibreAlps12.png')]),
    512
  );
  const mesh = createTerrainRgbMesh(
    { x, y, level, radii: [6378137, 6378137, 6356752.3142451793], source, plan },
    [{ ...plan.tiles[0]!, ...raster }]
  );
  assert.equal(mesh.surfaceVertexCount, 4225);
  assert.equal(mesh.indices.length, 26112);
  assert.ok(mesh.minimumHeight >= 564 && mesh.maximumHeight <= 1385);
  let steepest = 1;
  for (let i = 0; i < mesh.surfaceVertexCount; i++) {
    const n = new Cartesian3(mesh.normals[i * 3]!, mesh.normals[i * 3 + 1]!, mesh.normals[i * 3 + 2]!);
    assert.ok(Math.abs(Cartesian3.magnitude(n) - 1) < 2e-6);
    const p = new Cartesian3(
      mesh.vertices[i * 5]! + mesh.center[0],
      mesh.vertices[i * 5 + 1]! + mesh.center[1],
      mesh.vertices[i * 5 + 2]! + mesh.center[2]
    );
    steepest = Math.min(steepest, Cartesian3.dot(n, Ellipsoid.WGS84.geodeticSurfaceNormal(p)));
  }
  assert.ok(steepest > 0 && steepest < 0.999);
});

it('keeps adjacent raster columns distinct above the composite-number safe-integer range', () => {
  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: '/{z}/{x}/{y}.png',
    maximumLevel: 28,
    tileSize: 8,
    gridSize: 17,
    heightReference: 'ellipsoid',
  });
  const tile = { x: 2 ** 28, y: 2 ** 27, level: 28 };
  const plan = planTerrainRgbTile(tile, source);
  const rasters = plan.tiles.map((address) => ({
    ...address,
    width: 8,
    heights: new Float32Array(64).fill(address.x % 2 === 0 ? 1000 : 2000),
  }));
  const mesh = createTerrainRgbMesh(
    { ...tile, radii: [6378137, 6378137, 6356752.3142451793], source, plan },
    rasters
  );
  assert.equal(mesh.heights[0], 1500);
  assert.equal(mesh.heights[16], 1000);
});

it('adapts height bounds once to float32 storage without accepting a whole extra encoded step', () => {
  const tile = { x: 16, y: 7, level: 4 };
  const radii = [6378137, 6378137, 6356752.3142451793] as const;
  for (const value of [800.1, 800]) {
    const source = readTerrainRgbConfiguration({
      kind: 'terrainRgb',
      url: '/{z}/{x}/{y}.png',
      maximumLevel: 4,
      tileSize: 8,
      gridSize: 17,
      heightReference: 'ellipsoid',
      heightRange: [800.1, 800.1],
    });
    const plan = planTerrainRgbTile(tile, source);
    const rasters = plan.tiles.map((address) => ({
      ...address,
      width: 8,
      heights: new Float32Array(64).fill(value),
    }));
    if (value === 800.1) {
      assert.doesNotThrow(() => createTerrainRgbMesh({ ...tile, radii, source, plan }, rasters));
    } else {
      assert.throws(() => createTerrainRgbMesh({ ...tile, radii, source, plan }, rasters), /declared/);
    }
  }
});

/** Build a custom-encoded 8-bit RGBA PNG fixture from explicit [r, g, b, a] bytes. */
function _customPng(size: number, rgba: readonly [number, number, number, number]): Blob {
  const chunks: Buffer[] = [];
  const chunk = (name: string, data: Buffer): void => {
    const type = Buffer.from(name);
    const body = Buffer.concat([type, data]);
    let crc = 0xffffffff;
    for (const b of body) {
      crc ^= b;
      for (let i = 0; i < 8; i++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    const head = Buffer.alloc(4);
    const tail = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    chunks.push(head, body, tail);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  chunk('IHDR', header);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = rgba[0];
      raw[o + 1] = rgba[1];
      raw[o + 2] = rgba[2];
      raw[o + 3] = rgba[3];
    }
  }
  chunk('IDAT', deflateSync(raw));
  chunk('IEND', Buffer.alloc(0));
  return new Blob([Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ...chunks])]);
}

it('decodes 1 mm RGB24, AWS Terrarium 3.9 mm and RGBA32 encodings with sub-millimetre fidelity at 8848.862 m', async () => {
  const everest = 8848.862;
  const [mr, mg, mb] = encodeRgb24Height(everest, MILLIMETER_TERRAIN_RGB_ENCODING);
  const mmRaster = await decodeTerrainRgbPng(
    _customPng(8, [mr, mg, mb, 255]),
    8,
    MILLIMETER_TERRAIN_RGB_ENCODING
  );
  const mmReconstructed = mmRaster.referenceHeight + mmRaster.relativeHeights[0]!;
  assert.ok(Math.abs(mmReconstructed - everest) < 0.001);

  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: '/{z}/{x}/{y}.png',
    maximumLevel: 4,
    tileSize: 8,
    gridSize: 17,
    heightReference: 'ellipsoid',
    encoding: MILLIMETER_TERRAIN_RGB_ENCODING,
  });
  const tile = { x: 16, y: 7, level: 4 };
  const plan = planTerrainRgbTile(tile, source);
  const mesh = createTerrainRgbMesh(
    { ...tile, radii: [6378137, 6378137, 6356752.3142451793], source, plan },
    plan.tiles.map((address) => ({ ...address, ...mmRaster }))
  );
  assert.ok(mesh.heightGrid !== undefined);
  assert.ok(mesh.referenceHeight !== undefined);
  const gridSample = mesh.heightGrid.referenceHeight + mesh.heightGrid.relativeHeights[19 + 1]!;
  assert.ok(Math.abs(gridSample - everest) < 0.001);
  assert.equal(readTerrainRgbMesh(mesh).referenceHeight, mesh.referenceHeight);

  // AWS Terrarium 3.9 mm precision check.
  const [tr, tg, tb] = encodeRgb24Height(3776.25, TERRARIUM_TERRAIN_RGB_ENCODING);
  const terrariumRaster = await decodeTerrainRgbPng(
    _customPng(8, [tr, tg, tb, 255]),
    8,
    TERRARIUM_TERRAIN_RGB_ENCODING
  );
  assert.ok(Math.abs(terrariumRaster.referenceHeight + terrariumRaster.relativeHeights[0]! - 3776.25) < 0.004);

  // RGBA32 encoding with noDataCode = 0.
  const rgba32 = readTerrainHeightEncoding({ kind: 'rgba32', base: -1000, interval: 0.0005, noDataCode: 0 });
  assert.equal(rgba32.kind, 'rgba32');
  const encodedValid = encodeRgba32Height(everest, rgba32);
  const validRgbaRaster = await decodeTerrainRgbPng(_customPng(8, encodedValid), 8, rgba32);
  assert.ok(Math.abs(validRgbaRaster.referenceHeight + validRgbaRaster.relativeHeights[0]! - everest) < 0.0005);
  const noDataRgbaRaster = await decodeTerrainRgbPng(_customPng(8, [0, 0, 0, 0]), 8, rgba32);
  assert.ok(Number.isNaN(noDataRgbaRaster.heights[0]!));
  assert.ok(Number.isNaN(noDataRgbaRaster.relativeHeights[0]!));
});

it('builds gridSize=257 Uint32 meshes, edges and halo height grids cleanly without uint16 overflow', async () => {
  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: '/{z}/{x}/{y}.png',
    maximumLevel: 12,
    tileSize: 512,
    gridSize: 257,
    heightReference: 'source',
  });
  const level = 14;
  const x = Math.floor(((11.3818359375 + 180) / 360) * 2 ** (level + 1));
  const y = Math.floor(((90 - 47.249406957888446) / 180) * 2 ** level);
  const plan = planTerrainRgbTile({ x, y, level }, source);
  const raster = await decodeTerrainRgbPng(
    new Blob([readFileSync('tests/fixtures/terrainRgb/maplibreAlps12.png')]),
    512
  );
  const mesh = createTerrainRgbMesh(
    { x, y, level, radii: [6378137, 6378137, 6356752.3142451793], source, plan },
    [{ ...plan.tiles[0]!, ...raster }]
  );
  assert.equal(mesh.surfaceVertexCount, 257 * 257);
  assert.equal(mesh.heights.length, 257 * 257 + 4 * 257);
  assert.ok(mesh.indices instanceof Uint32Array);
  assert.equal(mesh.indices.length, 256 * 256 * 6 + 256 * 24);
  assert.ok(mesh.edges.west instanceof Uint32Array);
  assert.equal(mesh.edges.west.length, 257);
  assert.equal(mesh.edges.south[0], 257 * 257 - 1);
  assert.ok(mesh.heightGrid !== undefined);
  assert.equal(mesh.heightGrid.width, 257);
  assert.equal(mesh.heightGrid.height, 257);
  assert.equal(mesh.heightGrid.halo, 1);
  assert.equal(mesh.heightGrid.relativeHeights.length, 259 * 259);
  assert.equal(readTerrainRgbMesh(mesh).indices, mesh.indices);
});

it('isolates decoded raster caches across distinct height encodings in TerrainRgbMeshLoader', async () => {
  const loader = new TerrainRgbMeshLoader();
  const tile = { x: 16, y: 7, level: 4, radii: [6378137, 6378137, 6356752.3142451793] as const };
  const blob = _customPng(8, [128, 10, 0, 255]);
  const mapboxSource = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: '/{z}/{x}/{y}.png',
    maximumLevel: 4,
    tileSize: 8,
    gridSize: 17,
    heightReference: 'ellipsoid',
  });
  const terrariumSource = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: '/{z}/{x}/{y}.png',
    maximumLevel: 4,
    tileSize: 8,
    gridSize: 17,
    heightReference: 'ellipsoid',
    encoding: TERRARIUM_TERRAIN_RGB_ENCODING,
  });
  const plan = planTerrainRgbTile(tile, mapboxSource);
  const controller = new AbortController();
  const mapboxMesh = await loader.prepare(
    { ...tile, source: mapboxSource, plan, tiles: plan.tiles.map((a) => ({ ...a, key: `k:${a.x}:${a.y}`, blob })) },
    controller.signal
  );
  const terrariumMesh = await loader.prepare(
    { ...tile, source: terrariumSource, plan, tiles: plan.tiles.map((a) => ({ ...a, key: `k:${a.x}:${a.y}`, blob })) },
    controller.signal
  );
  // [128, 10, 0] is -10000 + (128*65536 + 10*256)*0.1 = 829116.8 m in Mapbox vs 10.0 m in Terrarium.
  assert.ok(Math.abs(mapboxMesh.minimumHeight - 829116.8) < 1);
  assert.ok(Math.abs(terrariumMesh.minimumHeight - 10) < 0.01);
  loader.destroy();
});

it('omits terrain vertex normals cleanly when normalMode="none" while preserving geometry and heightGrid', async () => {
  const loader = new TerrainRgbMeshLoader();
  const tile = { x: 16, y: 7, level: 4, radii: [6378137, 6378137, 6356752.3142451793] as const };
  const blob = _customPng(8, [128, 10, 0, 255]);
  const source = readTerrainRgbConfiguration({
    kind: 'terrainRgb',
    url: '/{z}/{x}/{y}.png',
    maximumLevel: 4,
    tileSize: 8,
    gridSize: 17,
    heightReference: 'ellipsoid',
    encoding: TERRARIUM_TERRAIN_RGB_ENCODING,
    normalMode: 'none',
  });
  const plan = planTerrainRgbTile(tile, source);
  const mesh = await loader.prepare(
    { ...tile, source, plan, tiles: plan.tiles.map((a) => ({ ...a, key: `n:${a.x}:${a.y}`, blob })) },
    new AbortController().signal
  );
  assert.equal(mesh.normals, undefined);
  assert.ok(Math.abs(mesh.minimumHeight - 10) < 0.01);
  assert.ok(mesh.heightGrid !== undefined);
  loader.destroy();
});
