import assert from 'node:assert/strict';
import test from 'node:test';
import { BoundingSphere, Cartesian3, Matrix4 } from '@cesium/core';
import {
  NANITE_CLUSTER_FLAG_F32_POS,
  NANITE_CLUSTER_FLAG_HAS_UV0,
  NANITE_CLUSTER_FLAG_RAW_TRIS,
  decodeOctNormal,
  encodeOctNormal,
  packCompactTexturedCluster,
  unpackBitOctNormal,
  unpackUvWordOffset,
} from '../../../src/render/features/virtualGeometry/unified/NaniteLimits.js';
import { NanitePagePool } from '../../../src/render/features/virtualGeometry/unified/NanitePagePool.js';
import { NaniteSceneTable } from '../../../src/render/features/virtualGeometry/unified/NaniteSceneTable.js';
import { NaniteVisibilityPass } from '../../../src/render/features/virtualGeometry/unified/NaniteVisibilityPass.js';
import { parseBcDds } from '../../../src/render/features/virtualGeometry/unified/textures/ddsReader.js';
import { NaniteDownloadMonitor } from '../../../src/render/features/virtualGeometry/unified/textures/NaniteDownloadMonitor.js';
import {
  buildCompactNanitePbrModel,
  clusterizeIndexedMeshToCompactNanite,
} from '../../../src/render/features/virtualGeometry/unified/textures/NanitePbrMeshBuilder.js';
import {
  NaniteTextureBank,
  computeRequiredTexels,
  dimensionForRequiredTexels,
} from '../../../src/render/features/virtualGeometry/unified/textures/NaniteTextureBank.js';
import {
  readNanitePbrDescriptor,
  readNanitePbrTextureManifest,
} from '../../../src/shared/nanite/NanitePbrMaterial.js';
import { readModelOptions } from '../../../src/shared/protocol/ModelProtocol.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

function makeSyntheticDx10Dds(width: number, height: number, dxgiFormat: number): ArrayBuffer {
  const blocksX = Math.max(1, Math.ceil(width / 4));
  const blocksY = Math.max(1, Math.ceil(height / 4));
  const dataBytes = blocksX * blocksY * 16;
  const buf = new ArrayBuffer(148 + dataBytes);
  const view = new DataView(buf);
  view.setUint32(0, 0x20534444, true); // "DDS "
  view.setUint32(4, 124, true);
  view.setUint32(12, height, true);
  view.setUint32(16, width, true);
  view.setUint32(28, 1, true); // mipMapCount
  view.setUint32(84, 0x30315844, true); // "DX10"
  view.setUint32(128, dxgiFormat, true);
  new Uint8Array(buf, 148).fill(0x5a);
  return buf;
}

function evalBaryCpu(
  c0: readonly [number, number, number, number],
  c1: readonly [number, number, number, number],
  c2: readonly [number, number, number, number],
  px: number,
  py: number,
  width: number,
  height: number
) {
  const invW = 1 / width;
  const invH = 1 / height;
  const ndcX = px * invW * 2 - 1;
  const ndcY = 1 - py * invH * 2;
  const e0x = c0[0] - ndcX * c0[3];
  const e0y = c0[1] - ndcY * c0[3];
  const e1x = c1[0] - ndcX * c1[3];
  const e1y = c1[1] - ndcY * c1[3];
  const e2x = c2[0] - ndcX * c2[3];
  const e2y = c2[1] - ndcY * c2[3];
  const cross = (a: readonly [number, number, number], b: readonly [number, number, number]) =>
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]] as const;
  const ex = [e0x, e1x, e2x] as const;
  const ey = [e0y, e1y, e2y] as const;
  const cw = [c0[3], c1[3], c2[3]] as const;
  const wb = cross(ex, ey);
  const sumB = wb[0] + wb[1] + wb[2];
  const invSum = 1 / sumB;
  const b = [wb[0] * invSum, wb[1] * invSum, wb[2] * invSum] as const;
  const dWbDx = cross([-cw[0] * 2 * invW, -cw[1] * 2 * invW, -cw[2] * 2 * invW], ey);
  const dWbDy = cross(ex, [cw[0] * 2 * invH, cw[1] * 2 * invH, cw[2] * 2 * invH]);
  const dSumDx = dWbDx[0] + dWbDx[1] + dWbDx[2];
  const dSumDy = dWbDy[0] + dWbDy[1] + dWbDy[2];
  const dBdx = [
    (dWbDx[0] - b[0] * dSumDx) * invSum,
    (dWbDx[1] - b[1] * dSumDx) * invSum,
    (dWbDx[2] - b[2] * dSumDx) * invSum,
  ] as const;
  const dBdy = [
    (dWbDy[0] - b[0] * dSumDy) * invSum,
    (dWbDy[1] - b[1] * dSumDy) * invSum,
    (dWbDy[2] - b[2] * dSumDy) * invSum,
  ] as const;
  return { b, dBdx, dBdy };
}

test('Analytic perspective-correct barycentric derivatives match central finite differences to < 1e-5', () => {
  // Strongly perspective-foreshortened triangle (different clip w0, w1, w2).
  const c0 = [-0.6, -0.4, 0.25, 1.2] as const;
  const c1 = [1.4, -0.7, 0.45, 2.8] as const;
  const c2 = [0.2, 1.9, 0.85, 4.1] as const;
  const width = 1280;
  const height = 720;
  const px = 612.5;
  const py = 381.5;
  const eps = 1e-3;

  const analytic = evalBaryCpu(c0, c1, c2, px, py, width, height);
  const pxPlus = evalBaryCpu(c0, c1, c2, px + eps, py, width, height);
  const pxMinus = evalBaryCpu(c0, c1, c2, px - eps, py, width, height);
  const pyPlus = evalBaryCpu(c0, c1, c2, px, py + eps, width, height);
  const pyMinus = evalBaryCpu(c0, c1, c2, px, py - eps, width, height);

  assert.ok(Math.abs(analytic.b[0] + analytic.b[1] + analytic.b[2] - 1) < 1e-12);
  for (let i = 0; i < 3; i++) {
    const fdX = (pxPlus.b[i]! - pxMinus.b[i]!) / (2 * eps);
    const fdY = (pyPlus.b[i]! - pyMinus.b[i]!) / (2 * eps);
    assert.ok(Math.abs(analytic.dBdx[i]! - fdX) < 1e-6, `dBdx[${i}] mismatch: ${analytic.dBdx[i]} vs ${fdX}`);
    assert.ok(Math.abs(analytic.dBdy[i]! - fdY) < 1e-6, `dBdy[${i}] mismatch: ${analytic.dBdy[i]} vs ${fdY}`);
  }
});

test('Compact textured cluster packs F32 positions, octahedral normals, raw tris, and 16-bit UV0 accurately', () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0.5, 0, 1, -0.25]);
  const normals = new Float32Array([0, 0, 1, 0.5, 0.5, 0.70710678, -0.6, 0.0, 0.8, 0, -1, 0]);
  const uvs = new Float32Array([0.05, 0.1, 0.95, 0.12, 0.93, 0.88, 0.07, 0.91]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);

  const packed = packCompactTexturedCluster({ positions, normals, uvs, indices, normBits: 10 });
  const hdr0 = packed.words[0]!;
  assert.equal(hdr0 & 0x1ff, 4);
  assert.equal((hdr0 >>> 9) & 0xff, 2);
  assert.equal(
    (hdr0 >>> 17) & 7,
    NANITE_CLUSTER_FLAG_F32_POS | NANITE_CLUSTER_FLAG_HAS_UV0 | NANITE_CLUSTER_FLAG_RAW_TRIS
  );
  const uvOff = unpackUvWordOffset(packed.words[5]!);
  assert.equal(uvOff, packed.uvWordOffset);
  assert.ok(uvOff > 8);

  const floats = new Float32Array(packed.words.buffer);
  const minU = floats[uvOff]!;
  const minV = floats[uvOff + 1]!;
  const scaleU = floats[uvOff + 2]!;
  const scaleV = floats[uvOff + 3]!;
  for (let v = 0; v < 4; v++) {
    const rawUv = packed.words[uvOff + 4 + v]!;
    const decU = minU + (rawUv & 0xffff) * scaleU;
    const decV = minV + (rawUv >>> 16) * scaleV;
    assert.ok(Math.abs(decU - uvs[v * 2]!) < 1e-4, `UV u round-trip drift at v=${v}`);
    assert.ok(Math.abs(decV - uvs[v * 2 + 1]!) < 1e-4, `UV v round-trip drift at v=${v}`);

    const [nx, ny, nz] = unpackBitOctNormal(packed.words, packed.words[6]!, v, 10);
    const dot = nx * normals[v * 3]! + ny * normals[v * 3 + 1]! + nz * normals[v * 3 + 2]!;
    assert.ok(dot > 0.999, `Octahedral normal dot=${dot} too low at v=${v}`);
  }

  // Verify encodeOctNormal/decodeOctNormal on negative hemisphere too.
  const [qx, qy] = encodeOctNormal(-0.4, -0.5, -0.76811457, 10);
  const [dx, dy, dz] = decodeOctNormal(qx, qy, 10);
  assert.ok(dx * -0.4 + dy * -0.5 + dz * -0.76811457 > 0.999);

  // Untextured cluster carries zero UV overhead.
  const noUv = packCompactTexturedCluster({ positions, normals, indices, normBits: 10 });
  assert.equal((noUv.words[0]! >>> 17) & NANITE_CLUSTER_FLAG_HAS_UV0, 0);
  assert.equal(unpackUvWordOffset(noUv.words[5]!), 0);
});

test('parseBcDds decodes DX10 BC7 sRGB and BC5 normal headers and block slices', () => {
  const bc7 = parseBcDds(makeSyntheticDx10Dds(512, 512, 99));
  assert.equal(bc7.width, 512);
  assert.equal(bc7.height, 512);
  assert.equal(bc7.dxgiFormat, 99);
  assert.equal(bc7.levels.length, 1);
  assert.equal(bc7.levels[0]!.bytesPerRow, 128 * 16);
  assert.equal(bc7.levels[0]!.data.byteLength, 128 * 128 * 16);

  const bc5 = parseBcDds(makeSyntheticDx10Dds(4, 4, 83));
  assert.equal(bc5.levels[0]!.data.byteLength, 16);
});

test('clusterizeIndexedMeshToCompactNanite splits a 600-triangle grid into valid <=128-tri clusters and installs into NanitePagePool', async (t) => {
  const grid = 18; // 17 * 17 * 2 = 578 triangles
  const positions = new Float32Array(grid * grid * 3);
  const normals = new Float32Array(grid * grid * 3);
  const uvs = new Float32Array(grid * grid * 2);
  for (let y = 0; y < grid; y++) {
    for (let x = 0; x < grid; x++) {
      const idx = y * grid + x;
      positions[idx * 3] = x * 0.1;
      positions[idx * 3 + 1] = y * 0.1;
      positions[idx * 3 + 2] = Math.sin(x * 0.3) * 0.05;
      normals[idx * 3 + 2] = 1;
      uvs[idx * 2] = x / (grid - 1);
      uvs[idx * 2 + 1] = y / (grid - 1);
    }
  }
  const indicesList: number[] = [];
  for (let y = 0; y < grid - 1; y++) {
    for (let x = 0; x < grid - 1; x++) {
      const a = y * grid + x;
      const b = a + 1;
      const c = a + grid;
      const d = c + 1;
      indicesList.push(a, b, d, a, d, c);
    }
  }
  const indices = Uint32Array.from(indicesList);
  const built = clusterizeIndexedMeshToCompactNanite({
    key: 'test-grid',
    positions,
    normals,
    uvs,
    indices,
    cullMode: 2,
    blend: false,
  });
  assert.ok(built.clusters.length >= 5);
  assert.equal(built.totalTriangles, 578);
  assert.ok(
    Math.abs(built.texelFactor - 1.7) < 0.08,
    `Expected ~1.7 m/UV texelFactor, got ${built.texelFactor}`
  );
  assert.ok(built.spatialBounds.length >= 1);
  for (const cl of built.clusters) {
    assert.ok(cl.triangleCount >= 1 && cl.triangleCount <= 128);
    assert.ok(cl.vertexCount >= 3 && cl.vertexCount <= 256);
  }

  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  const dirWrites: Uint32Array[] = [];
  const origWrite = (
    fixture.backend.device.queue as unknown as { writeBuffer?: (...args: unknown[]) => void }
  ).writeBuffer;
  const wrappedQueue = {
    ...(fixture.backend.device.queue as object),
    writeBuffer(buf: GPUBuffer, off: number, src: ArrayBufferView | ArrayBuffer) {
      if (buf === pool.clusterDirectoryBuffer && src instanceof Uint32Array && src.length === 12) {
        dirWrites.push(new Uint32Array(src));
      }
      origWrite?.call(fixture.backend.device.queue, buf, off, src);
    },
  };
  const checkedBackend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return { ...(target.device as object), queue: wrappedQueue };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as unknown as typeof fixture.backend;

  const pool = await NanitePagePool.create(checkedBackend);
  const scene = NaniteSceneTable.create(checkedBackend, { maxBanks: pool.geometry.maxBanks });
  const page = pool.installCompactPage({ onPageEvicted() {} }, 1, built.clusters);
  assert.ok(page !== undefined);
  assert.equal(page.clusterSlots.length, built.clusters.length);
  assert.equal(dirWrites.length, built.clusters.length);
  for (let i = 0; i < built.clusters.length; i++) {
    const packed = dirWrites[i]![7]!;
    const triCount = (packed >>> 8) & 0xff;
    const cullMode = (packed >>> 16) & 0x3;
    const blend = (packed >>> 18) & 0x1;
    const triBand = (packed >>> 19) & 0x3;
    const expectedBand = triCount <= 32 ? 0 : triCount <= 64 ? 1 : 2;
    assert.equal(triCount, built.clusters[i]!.triangleCount);
    assert.equal(cullMode, 2);
    assert.equal(blend, 0);
    assert.equal(triBand, expectedBand, `triBand mismatch for cluster ${i} (tris=${triCount})`);
  }

  const res = scene.registerResource(built.directory);
  scene.setPageResidency(res, 0, page.clusterSlots);
  const inst = scene.addInstance(res, {
    modelMatrix: Matrix4.IDENTITY,
    cullMode: 2,
    pbrMaterialSlot: 3,
  });
  assert.equal(scene.activeInstanceCount, 1);

  scene.removeInstance(inst);
  scene.unregisterResource(res);
  pool.releasePage(page, true);
  scene.destroy();
  pool.destroy();
});

test('NaniteTextureBank loads 512px BC7/BC5 resident tail and promotes atomically to 1024px on close camera', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  let copyTexCalls = 0;
  let writeTexCalls = 0;
  let destroyedTextures = 0;
  const createdTextures: {
    format: string;
    size: { width: number; height: number; depthOrArrayLayers?: number };
    mipLevelCount: number;
  }[] = [];

  const mockDevice = fixture.backend.device as unknown as Record<string, unknown>;
  const origQueue = (mockDevice.queue as Record<string, unknown>) ?? {};
  const wrappedDevice = new Proxy(mockDevice, {
    get(target, prop) {
      if (prop === 'features') {
        return new Set(['texture-compression-bc']);
      }
      if (prop === 'createSampler') {
        return () => ({});
      }
      if (prop === 'createTexture') {
        return (desc: {
          format: string;
          size: { width: number; height: number; depthOrArrayLayers?: number };
          mipLevelCount?: number;
        }) => {
          createdTextures.push({
            format: desc.format,
            size: desc.size,
            mipLevelCount: desc.mipLevelCount ?? 1,
          });
          return {
            format: desc.format,
            mipLevelCount: desc.mipLevelCount ?? 1,
            createView: () => ({}),
            destroy: () => {
              destroyedTextures++;
            },
          };
        };
      }
      if (prop === 'createCommandEncoder') {
        return () => ({
          copyTextureToTexture: () => {
            copyTexCalls++;
          },
          finish: () => ({}),
        });
      }
      if (prop === 'queue') {
        return {
          ...origQueue,
          writeBuffer: () => {},
          writeTexture: () => {
            writeTexCalls++;
          },
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const wrappedBackend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return wrappedDevice;
      }
      if (prop === 'supportedTextureCompressions') {
        return { bc: true, astc: false, etc2: false };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as unknown as typeof fixture.backend;

  const ddsMap = new Map<string, ArrayBuffer>([
    ['https://example.test/diff_512.dds', makeSyntheticDx10Dds(512, 512, 99)],
    ['https://example.test/arm_512.dds', makeSyntheticDx10Dds(512, 512, 98)],
    ['https://example.test/nor_512.dds', makeSyntheticDx10Dds(512, 512, 83)],
    ['https://example.test/diff_1024.dds', makeSyntheticDx10Dds(1024, 1024, 99)],
    ['https://example.test/arm_1024.dds', makeSyntheticDx10Dds(1024, 1024, 98)],
    ['https://example.test/nor_1024.dds', makeSyntheticDx10Dds(1024, 1024, 83)],
  ]);

  const mockResources = {
    fetch(opts: { url: string }) {
      const buf = ddsMap.get(opts.url);
      if (!buf) {
        return {
          id: 1,
          promise: Promise.reject(new Error('404 ' + opts.url)),
          cancel() {},
          setPriority() {},
        };
      }
      return {
        id: 1,
        promise: Promise.resolve({ blob: new Blob([buf]) }),
        cancel() {},
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const pool = await NanitePagePool.create(wrappedBackend);
  const bank = await NaniteTextureBank.create(wrappedBackend, mockResources);
  const vis = await NaniteVisibilityPass.create(wrappedBackend, pool, bank);

  assert.equal(bank.compressionMode, 'bc7-bc5');
  assert.equal(bank.hasMaterials, false);

  const handle = await bank.registerMaterial({
    name: 'Camera_01_body',
    albedoMips: [
      { mip: 2, width: 1024, height: 1024, url: 'https://example.test/diff_1024.dds', format: 'bc7-srgb' },
      { mip: 3, width: 512, height: 512, url: 'https://example.test/diff_512.dds', format: 'bc7-srgb' },
    ],
    armMips: [
      { mip: 2, width: 1024, height: 1024, url: 'https://example.test/arm_1024.dds', format: 'bc7-linear' },
      { mip: 3, width: 512, height: 512, url: 'https://example.test/arm_512.dds', format: 'bc7-linear' },
    ],
    normalMips: [
      { mip: 2, width: 1024, height: 1024, url: 'https://example.test/nor_1024.dds', format: 'bc5-linear' },
      { mip: 3, width: 512, height: 512, url: 'https://example.test/nor_512.dds', format: 'bc5-linear' },
    ],
    initialMaxDimension: 512,
    targetMaxDimension: 1024,
    streaming: true,
  });

  assert.equal(bank.hasMaterials, true);
  assert.equal(writeTexCalls, 3);
  const initialDiag = bank.inspectDiagnostics();
  assert.equal(initialDiag.arrayDimension, 512);
  assert.equal(initialDiag.materials[0]!.residentDimension, 512);
  assert.equal(initialDiag.materials[0]!.format, 'bc7-bc5');

  // Verify exact physical 1:1 texel-density math: 3.1m/UV facade at 30m needs <= 256px (never 4096px),
  // whereas at 1.0m macro distance on 1080p it genuinely requires 4096px.
  const farReq = computeRequiredTexels(3.1, 30.0, 1.732, 1080, 0);
  assert.ok(farReq < 200, `Expected far facade req < 200px, got ${farReq}`);
  assert.equal(dimensionForRequiredTexels(farReq, 256, 4096), 256);
  // Nearest-mip (+0.5 / sqrt(2)) thresholds match Camera SVT floor(log2(rho) + 0.5).
  assert.equal(dimensionForRequiredTexels(350, 256, 4096), 256);
  assert.equal(dimensionForRequiredTexels(370, 256, 4096), 512);
  assert.equal(dimensionForRequiredTexels(700, 256, 4096), 512);
  assert.equal(dimensionForRequiredTexels(740, 256, 4096), 1024);
  const macroReq = computeRequiredTexels(3.1, 1.0, 1.732, 1080, 0);
  assert.ok(macroReq > 2500, `Expected macro req > 2500px, got ${macroReq}`);
  assert.equal(dimensionForRequiredTexels(macroReq, 256, 4096), 4096);

  // Attach close bounding sphere (texelFactor = 2.0m/UV) so camera at 2.0m (surfaceDist=1.0m) demands >= 1024px.
  bank.attachMaterialBounds(handle, new BoundingSphere(new Cartesian3(0, 0, 0), 1.0), 2.0);
  bank.updateStreaming({ x: 0, y: 0, z: 2.0 }, 2.0, 1080, 1000);

  // Wait for async promotion microtasks to settle.
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 5));
    if (bank.inspectDiagnostics().promotionCount >= 1) {
      break;
    }
  }

  const promotedDiag = bank.inspectDiagnostics();
  assert.equal(promotedDiag.promotionCount, 1);
  assert.equal(promotedDiag.arrayDimension, 1024);
  assert.equal(promotedDiag.materials[0]!.residentDimension, 1024);
  assert.ok(copyTexCalls > 0, 'Array growth must preserve existing mips via copyTextureToTexture');
  const destroyedBeforeDemote = destroyedTextures;
  assert.ok(destroyedBeforeDemote >= 3, 'Old texture triplet must be retired after atomic swap');

  // Verify continuous fractional MipFade starts at old mip (1.0), blends smoothly across ticks, and finishes at 0.0.
  assert.ok(
    Math.abs(bank.getMaterialMinResidentMip(handle.slot) - 1.0) < 1e-4,
    `Expected MipFade to start smoothly at mip 1.0, got ${bank.getMaterialMinResidentMip(handle.slot)}`
  );
  bank.tickMipFade(1000);
  bank.tickMipFade(1100);
  const midFadeMip = bank.getMaterialMinResidentMip(handle.slot);
  assert.ok(
    midFadeMip > 0.4 && midFadeMip < 0.9,
    `Expected fractional mid-fade mip in (0.4, 0.9), got ${midFadeMip}`
  );
  for (let t = 1200; t <= 1600; t += 100) {
    bank.tickMipFade(t);
  }
  assert.ok(
    bank.getMaterialMinResidentMip(handle.slot) < 1e-4,
    `Expected MipFade to finish at 0.0, got ${bank.getMaterialMinResidentMip(handle.slot)}`
  );

  // Pull camera far away (60m): start hysteresis timer, verify smooth pre-fade in final 320ms window, then demote & shrink!
  bank.updateStreaming({ x: 0, y: 0, z: 60.0 }, 2.0, 1080, 2000);
  assert.equal(bank.inspectDiagnostics().materials[0]!.targetDimension, 512);
  assert.equal(
    bank.inspectDiagnostics().materials[0]!.residentDimension,
    1024,
    'Hysteresis prevents instant thrash'
  );
  bank.tickMipFade(3950);
  bank.tickMipFade(4050);
  assert.ok(
    bank.getMaterialMinResidentMip(handle.slot) > 0.1,
    `Expected smooth pre-shrink fade-out before demotion, got ${bank.getMaterialMinResidentMip(handle.slot)}`
  );
  bank.updateStreaming({ x: 0, y: 0, z: 60.0 }, 2.0, 1080, 4500);
  const demotedDiag = bank.inspectDiagnostics();
  assert.equal(demotedDiag.demotionCount, 1);
  assert.equal(demotedDiag.materials[0]!.residentDimension, 512);
  assert.equal(demotedDiag.arrayDimension, 512, 'GPU array must shrink back down to reclaim VRAM');
  assert.equal(
    destroyedTextures,
    destroyedBeforeDemote + 3,
    'Old 1024px triplet must be destroyed on shrink'
  );

  // Verify frustum culling drops targetDimension back to initialMaxDimension when outside planes.
  bank.updateStreaming({ x: 0, y: 0, z: 2.0 }, 2.0, 1080, 5000, [{ x: 0, y: 0, z: 1, w: -10 }]);
  assert.equal(bank.inspectDiagnostics().materials[0]!.visible, false);
  assert.equal(bank.inspectDiagnostics().materials[0]!.targetDimension, 512);

  // Enable frame-pumped time-sliced mode and verify 3-frame staggered resize + 1 MiB/frame upload pacing.
  bank.pumpUploads(5100);
  const writesBeforeSliced = writeTexCalls;
  const createdBeforeSliced = createdTextures.length;
  bank.updateStreaming({ x: 0, y: 0, z: 2.0 }, 2.0, 1080, 5200);
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(bank.inspectDiagnostics().arrayDimension, 512, 'Staggered resize waits for frame pump');
  assert.equal(writeTexCalls, writesBeforeSliced, 'No writeTexture burst before pumpUploads');

  // Frame 0, 1, 2: allocate 1 channel texture per frame -> swap atomically on frame 2.
  bank.pumpUploads(5204);
  assert.equal(createdTextures.length - createdBeforeSliced, 1, 'Step 0 allocates only albedo array');
  assert.equal(bank.inspectDiagnostics().arrayDimension, 512);
  bank.pumpUploads(5208);
  assert.equal(createdTextures.length - createdBeforeSliced, 2, 'Step 1 allocates only arm array');
  assert.equal(bank.inspectDiagnostics().arrayDimension, 512);
  bank.pumpUploads(5212);
  assert.equal(createdTextures.length - createdBeforeSliced, 3, 'Step 2 allocates normal array and swaps');
  assert.equal(bank.inspectDiagnostics().arrayDimension, 1024);
  assert.equal(writeTexCalls, writesBeforeSliced, 'Resize frame must not mix writeTexture uploads');

  // Frames 3, 4, 5: 240Hz frame budget (1 MiB/frame) uploads 1x 1024px BC7/BC5 channel per frame.
  bank.pumpUploads(5216);
  assert.equal(writeTexCalls - writesBeforeSliced, 1);
  assert.equal(bank.inspectDiagnostics().promotionCount, 1, 'Material remains masked until final channel');
  bank.pumpUploads(5220);
  assert.equal(writeTexCalls - writesBeforeSliced, 2);
  assert.equal(bank.inspectDiagnostics().promotionCount, 1);
  bank.pumpUploads(5224);
  assert.equal(writeTexCalls - writesBeforeSliced, 3);
  assert.equal(bank.inspectDiagnostics().promotionCount, 2);
  assert.equal(bank.inspectDiagnostics().materials[0]!.residentDimension, 1024);

  bank.releaseMaterial(handle);
  assert.equal(bank.hasMaterials, false);
  vis.destroy();
  bank.destroy();
  pool.destroy();
});

test('ModelProtocol and NanitePbrMaterial validate nanitePbr descriptors and texture manifests', () => {
  const desc = readNanitePbrDescriptor({
    textureManifestUrl: '/assets/camera.json',
    preferCompressedTextures: true,
    svtEnabled: true,
    svtHeatmapOverlay: true,
    streaming: true,
    initialMaxDimension: 512,
    targetMaxDimension: 4096,
    lodBias: 0,
  });
  assert.equal(desc.targetMaxDimension, 4096);
  assert.equal(desc.svtEnabled, true);
  assert.equal(desc.svtHeatmapOverlay, true);

  const parsedModel = readModelOptions({
    type: 'nanitePbr',
    url: 'https://example.test/Camera_01.gltf',
    nanitePbr: { textureManifestUrl: 'https://example.test/manifest.json', streaming: true },
  });
  assert.equal(parsedModel.configuration.type, 'nanitePbr');
  assert.equal(parsedModel.configuration.nanitePbr?.streaming, true);

  const manifest = readNanitePbrTextureManifest(
    {
      version: 1,
      materials: [
        {
          materialName: 'Camera_01_body',
          albedo: [{ mip: 3, width: 512, height: 512, url: 'rdo_body_diff_m3.dds', format: 'bc7-srgb' }],
          svtTileUrlTemplate: 'svt_tile?mat=body&mip={mip}&tx={tx}&ty={ty}',
        },
      ],
    },
    'https://example.test/assets/manifest.json'
  );
  assert.equal(manifest.materials[0]!.albedo![0]!.url, 'https://example.test/assets/rdo_body_diff_m3.dds');
  assert.equal(
    manifest.materials[0]!.svtTileUrlTemplate,
    'https://example.test/assets/svt_tile?mat=body&mip={mip}&tx={tx}&ty={ty}'
  );

  // Verify buildCompactNanitePbrModel handles a minimal synthetic glTF JSON + buffer.
  const bin = new ArrayBuffer(12 * 3 + 12 * 3 + 8 * 3 + 6);
  const dv = new DataView(bin);
  // 3 positions
  const pos = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  pos.forEach((v, i) => dv.setFloat32(i * 4, v, true));
  // 3 normals
  const nor = [0, 0, 1, 0, 0, 1, 0, 0, 1];
  nor.forEach((v, i) => dv.setFloat32(36 + i * 4, v, true));
  // 3 uvs
  const uv = [0, 0, 1, 0, 0, 1];
  uv.forEach((v, i) => dv.setFloat32(72 + i * 4, v, true));
  // 3 u16 indices
  [0, 1, 2].forEach((v, i) => dv.setUint16(96 + i * 2, v, true));

  const built = buildCompactNanitePbrModel(
    {
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 36 },
        { buffer: 0, byteOffset: 72, byteLength: 24 },
        { buffer: 0, byteOffset: 96, byteLength: 6 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 2, componentType: 5126, count: 3, type: 'VEC2' },
        { bufferView: 3, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      materials: [
        { name: 'mat_opaque', doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } },
      ],
      meshes: [
        {
          primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }],
        },
      ],
      nodes: [{ mesh: 0, name: 'root' }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    },
    [new Uint8Array(bin)]
  );
  assert.equal(built.primitives.length, 1);
  assert.equal(built.primitives[0]!.triangleCount, 1);
  assert.equal(built.primitives[0]!.material.name, 'mat_opaque');
});

test('NaniteDownloadMonitor tracks chunk-by-chunk progress in real time without double-counting on finish', () => {
  const monitor = new NaniteDownloadMonitor();
  const id = monitor.begin('NTC Range · brick 高分Latent', 'ntc-range', 7_864_320);

  monitor.progress(id, 2_000_000, 7_864_320);
  const mid = monitor.inspect();
  assert.equal(mid.activeCount, 1);
  assert.equal(mid.activeReceivedBytes, 2_000_000);
  assert.equal(mid.activeExpectedBytes, 7_864_320);
  assert.equal(mid.totalNetworkBytes, 2_000_000);
  assert.ok(mid.currentNetworkBytesPerSec > 0);
  assert.ok(mid.peakNetworkBytesPerSec > 0);
  assert.equal(mid.inFlight[0]!.receivedBytes, 2_000_000);

  monitor.progress(id, 5_500_000, 7_864_320);
  monitor.finish(id, 7_864_320, false, true);
  const done = monitor.inspect();
  assert.equal(done.activeCount, 0);
  assert.equal(done.activeReceivedBytes, 0);
  assert.equal(done.totalNetworkBytes, 7_864_320);
  assert.equal(done.totalCacheBytes, 0);
  assert.equal(done.totalCompleted, 1);
});

test('NaniteSvtBank and NaniteNtcBank support shared slots 0..255, transaction settle(submitted), and orthogonal mixed PBR/SVT/NTC resolve', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 128 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  let mapAsyncCalls = 0;
  const resolveUniformFlags: number[] = [];
  const origCreateBuffer = fixture.backend.device.createBuffer.bind(fixture.backend.device);
  (fixture.backend.device as { createBuffer: GPUDevice['createBuffer'] }).createBuffer = ((
    desc: GPUBufferDescriptor
  ) => {
    const buf = origCreateBuffer(desc);
    if (desc.label?.startsWith('nanite svt feedback readback')) {
      Object.assign(buf, {
        mapAsync: () => {
          mapAsyncCalls++;
          return Promise.resolve();
        },
        getMappedRange: () => new ArrayBuffer(desc.size),
        unmap: () => {},
      });
    }
    return buf;
  }) as GPUDevice['createBuffer'];

  const mockDevice = fixture.backend.device as unknown as Record<string, unknown>;
  const origQueue = (mockDevice.queue as Record<string, unknown>) ?? {};
  const origCreateEncoder = fixture.backend.device.createCommandEncoder.bind(fixture.backend.device);
  const origWriteBuffer = fixture.backend.device.queue.writeBuffer.bind(fixture.backend.device.queue);
  const wrappedDevice = new Proxy(mockDevice, {
    get(target, prop) {
      if (prop === 'features') {
        return new Set(['texture-compression-bc']);
      }
      if (prop === 'createSampler') {
        return () => ({});
      }
      if (prop === 'createRenderBundleEncoder') {
        return () => ({
          setBindGroup: () => {},
          setPipeline: () => {},
          drawIndirect: () => {},
          finish: () => ({ label: 'bundle' }),
        });
      }
      if (prop === 'createCommandEncoder') {
        return () => {
          const enc = origCreateEncoder();
          const origRender = enc.beginRenderPass.bind(enc);
          return Object.assign(enc, {
            copyTextureToTexture: () => {},
            beginRenderPass: (desc: GPURenderPassDescriptor) =>
              Object.assign(origRender(desc), {
                executeBundles: () => {},
              }),
          });
        };
      }
      if (prop === 'queue') {
        return {
          ...origQueue,
          writeBuffer: (
            buf: GPUBuffer,
            offset: number,
            src: ArrayBufferView | ArrayBuffer,
            dataOffset?: number,
            size?: number
          ) => {
            const elemBytes =
              ArrayBuffer.isView(src) && 'BYTES_PER_ELEMENT' in src
                ? (src as Uint32Array).BYTES_PER_ELEMENT
                : 1;
            const bytes = src instanceof ArrayBuffer ? src : src.buffer;
            const byteOff = (src instanceof ArrayBuffer ? 0 : src.byteOffset) + (dataOffset ?? 0) * elemBytes;
            const byteLen =
              size !== undefined ? size * elemBytes : src.byteLength - (dataOffset ?? 0) * elemBytes;
            if (offset === 0 && byteLen === 320) {
              const words = new Uint32Array(bytes, byteOff, 80);
              resolveUniformFlags.push(words[55]!);
            }
            origWriteBuffer(buf, offset, src, dataOffset, size);
          },
          writeTexture: () => {},
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const wrappedBackend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return wrappedDevice;
      }
      if (prop === 'supportedTextureCompressions') {
        return { bc: true, astc: false, etc2: false };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as unknown as typeof fixture.backend;

  const dds512 = makeSyntheticDx10Dds(512, 512, 99);
  const mockResources = {
    fetch() {
      return {
        id: 1,
        promise: Promise.resolve({ blob: new Blob([dds512]) }),
        cancel() {},
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const bank = await NaniteTextureBank.create(wrappedBackend, mockResources);

  // 1. High shared slot (>= 64, up to 255) registration in NaniteNtcBank and NaniteSvtBank.
  bank.ntcBank.registerSlot({
    slot: 200,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.5,
    metallicFactor: 0,
    doubleSided: true,
    uvScaleOffset: [1, 1, 0, 0],
  });
  assert.throws(
    () =>
      bank.ntcBank.registerSlot({
        slot: 256,
        baseColorFactor: [1, 1, 1, 1],
        roughnessFactor: 0.5,
        metallicFactor: 0,
        doubleSided: true,
        uvScaleOffset: [1, 1, 0, 0],
      }),
    RangeError
  );
  bank.ntcBank.unregisterSlot(200);

  const svt = await bank.ensureSvtBank('bc7-bc5');
  svt.registerMaterial({
    slot: 220,
    name: 'high-slot-svt',
    sourceFormat: 'bc7-bc5',
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.6,
    metallicFactor: 0.1,
    doubleSided: true,
    uvScaleOffset: [1, 1, 0, 0],
    tileUrlTemplate: 'https://example.test/svt_{mip}_{tx}_{ty}.bin',
    cacheBinding: undefined,
  });
  assert.throws(
    () =>
      svt.registerMaterial({
        slot: 256,
        name: 'oob-svt',
        sourceFormat: 'bc7-bc5',
        baseColorFactor: [1, 1, 1, 1],
        roughnessFactor: 0.6,
        metallicFactor: 0.1,
        doubleSided: true,
        uvScaleOffset: [1, 1, 0, 0],
        cacheBinding: undefined,
      }),
    RangeError
  );

  // 2. NaniteSvtBank feedback readback obeys settle(false) vs settle(true) frame transaction contract.
  await svt.ensureFeedbackPipeline();
  const dummyBuf = origCreateBuffer({ size: 512, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM });
  const fbInputs = {
    visResolveUniformBuffer: dummyBuf,
    visBufferView: {} as GPUTextureView,
    binnedRefsBuffer: dummyBuf,
    clusterDirectoryBuffer: dummyBuf,
    instancesBuffer: dummyBuf,
    transformsBuffer: dummyBuf,
    featureStyleBuffer: dummyBuf,
    bankBuffers: [dummyBuf],
    activeBatchCount: 1,
    visResolveUniformStride: 512,
    width: 640,
    height: 360,
  };
  for (let f = 1; f <= 7; f++) {
    const enc = wrappedBackend.device.createCommandEncoder();
    svt.encodeFeedbackPass(enc, fbInputs);
    svt.settle(true);
  }
  assert.equal(mapAsyncCalls, 0);
  // Frame 8 aborted -> settle(false) must NOT trigger mapAsync and must rewind frame counter.
  const enc8Abort = wrappedBackend.device.createCommandEncoder();
  svt.encodeFeedbackPass(enc8Abort, fbInputs);
  await Promise.resolve();
  assert.equal(mapAsyncCalls, 0, 'mapAsync must never fire before settle(true)');
  svt.settle(false);
  await Promise.resolve();
  assert.equal(mapAsyncCalls, 0, 'aborted frame must not map unsubmitted readback buffer');
  // Re-encoding frame 8 and settling true triggers mapAsync cleanly.
  const enc8Commit = wrappedBackend.device.createCommandEncoder();
  svt.encodeFeedbackPass(enc8Commit, fbInputs);
  svt.settle(true);
  await Promise.resolve();
  assert.equal(mapAsyncCalls, 1);
  svt.unregisterMaterial(220);

  // 3. Mixed standard PBR + SVT + NTC-sample scene dispatches all 3 resolve pipelines orthogonally.
  const pool = await NanitePagePool.create(wrappedBackend, { maxBytes: 4 * 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(wrappedBackend, { maxBanks: pool.geometry.maxBanks });
  const { NaniteCullPipeline } =
    await import('../../../src/render/features/virtualGeometry/unified/NaniteCullPipeline.js');
  const { NaniteFeatureStylePool } =
    await import('../../../src/render/features/virtualGeometry/unified/NaniteFeatureStylePool.js');
  const { ModelViewUniforms } = await import('../../../src/render/features/model/ModelViewUniforms.js');
  const cull = await NaniteCullPipeline.create(wrappedBackend, {
    maxBanks: pool.geometry.maxBanks,
    initialVisibleCapacity: 16,
  });
  const stylePool = new NaniteFeatureStylePool(fixture.backend);
  const viewUniforms = await ModelViewUniforms.create(fixture.backend);
  const vis = await NaniteVisibilityPass.create(wrappedBackend, pool, bank);
  await vis.ensureSvtResolvePipelines('bc7-bc5');
  await vis.ensureNtcResolvePipelines();

  const pbrHandle = await bank.registerMaterial({
    name: 'mix-pbr',
    albedoMips: [{ mip: 3, width: 512, height: 512, url: 'https://example.test/p.dds', format: 'bc7-srgb' }],
    streaming: false,
    targetMaxDimension: 512,
  });
  const svtHandle = await bank.registerMaterial({
    name: 'mix-svt',
    svtEnabled: true,
    svtTileUrlTemplate: 'https://example.test/svt_{mip}_{tx}_{ty}.bin',
    albedoMips: [{ mip: 3, width: 512, height: 512, url: 'https://example.test/s.dds', format: 'bc7-srgb' }],
  });
  bank.ntcBank.registerSlot({
    slot: 10,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.5,
    metallicFactor: 0,
    doubleSided: true,
    uvScaleOffset: [1, 1, 0, 0],
  });
  const bankInternal = bank as unknown as { _ntcSampleCount: number; _activeMaterialCount: number };
  bankInternal._ntcSampleCount = 1;
  bankInternal._activeMaterialCount += 1;
  assert.equal(bank.hasStandardPbrMaterials, true);
  assert.equal(bank.hasSvtMaterials, true);
  assert.equal(bank.hasNtcSampleMaterials, true);

  const built = clusterizeIndexedMeshToCompactNanite({
    key: 'mix-quad',
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    indices: new Uint32Array([0, 1, 2]),
    cullMode: 2,
    blend: false,
  });
  const page = pool.installCompactPage({ onPageEvicted() {} }, 99, built.clusters)!;
  const res = scene.registerResource(built.directory);
  scene.setPageResidency(res, 0, page.clusterSlots);
  const inst = scene.addInstance(res, {
    modelMatrix: Matrix4.IDENTITY,
    cullMode: 2,
    pbrMaterialSlot: pbrHandle.slot,
  });

  const depthSnap = {
    texture: {} as GPUTexture,
    view: {} as GPUTextureView,
    format: 'depth32float' as const,
    width: 640,
    height: 360,
    sampleCount: 1 as const,
    attachmentGeneration: 1,
    deviceGeneration: 1,
  };
  const frameView = {
    positionWC: new Cartesian3(0, 0, 10),
    viewMatrix: Matrix4.IDENTITY,
    projection: Matrix4.IDENTITY,
    relativeViewProjection: Matrix4.IDENTITY,
    viewRevision: 1,
    projectionRevision: 1,
    depthConvention: 'reverse-z-infinite-perspective',
  } as unknown as Parameters<NaniteVisibilityPass['encodeVisMain']>[6];

  resolveUniformFlags.length = 0;
  const encVis = wrappedBackend.device.createCommandEncoder();
  vis.encodeVisMain(
    encVis,
    depthSnap,
    cull,
    scene,
    stylePool,
    viewUniforms,
    frameView,
    undefined,
    false,
    1,
    true,
    false,
    1
  );
  // Active resolve mask must pack PBR (2) | SVT (4) | NTC (8) = 14 into vf.viewport.w.
  assert.equal((resolveUniformFlags[0]! & 14) >>> 0, 14);

  let resolvePipelinesSet = 0;
  let resolveIndirectDraws = 0;
  const fakePass = {
    setPipeline: () => {
      resolvePipelinesSet++;
    },
    setBindGroup: () => {},
    drawIndirect: () => {
      resolveIndirectDraws++;
    },
  } as unknown as GPURenderPassEncoder;
  vis.encodeResolve(fakePass, 'rgba16float', false);
  assert.equal(resolvePipelinesSet, 3, 'PBR, SVT, and NTC resolve pipelines must all execute orthogonally');
  assert.equal(resolveIndirectDraws, 3 * vis.activeBatchCount);

  (bank as unknown as { _ntcSampleCount: number })._ntcSampleCount = 0;
  bank.ntcBank.unregisterSlot(10);
  bank.releaseMaterial(pbrHandle);
  bank.releaseMaterial(svtHandle);
  scene.removeInstance(inst);
  scene.unregisterResource(res);
  pool.releasePage(page, true);
  dummyBuf.destroy();
  vis.destroy();
  viewUniforms.destroy();
  stylePool.destroy();
  cull.destroy();
  scene.destroy();
  bank.destroy();
  pool.destroy();
});

test('NaniteTextureBank & NaniteSvtBank prevent duplicate NTC cursor resets, unmap LRU-evicted SVT tiles before resolve, and mark external backend owners', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 128 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);
  const writtenPtMip0: Uint32Array[] = [];
  const origQueue = fixture.backend.device.queue;
  const wrappedDevice = new Proxy(fixture.backend.device, {
    get(target, prop) {
      if (prop === 'createTexture') {
        return (desc: GPUTextureDescriptor) =>
          ({
            label: desc.label ?? '',
            width: typeof desc.size === 'object' && 'width' in desc.size ? desc.size.width : 1,
            height: typeof desc.size === 'object' && 'height' in desc.size ? desc.size.height : 1,
            mipLevelCount: desc.mipLevelCount ?? 1,
            format: desc.format,
            createView: () => ({}),
            destroy: () => {},
          }) as unknown as GPUTexture;
      }
      if (prop === 'createSampler') {
        return () => ({}) as unknown as GPUSampler;
      }
      if (prop === 'queue') {
        return {
          ...origQueue,
          writeBuffer: origQueue.writeBuffer.bind(origQueue),
          writeTexture: (
            dst: { readonly texture?: { readonly label?: string }; readonly mipLevel?: number },
            data: ArrayBufferView
          ) => {
            if (dst.texture?.label?.startsWith('nanite svt page table') && dst.mipLevel === 0) {
              writtenPtMip0.push(
                new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2).slice()
              );
            }
          },
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const wrappedBackend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return wrappedDevice;
      }
      if (prop === 'supportedTextureCompressions') {
        return { bc: true, astc: false, etc2: false };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as unknown as typeof fixture.backend;

  const dds512 = makeSyntheticDx10Dds(512, 512, 99);
  const mockResources = {
    fetch() {
      return {
        id: 1,
        promise: Promise.resolve({ blob: new Blob([dds512]) }),
        cancel() {},
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const bank = await NaniteTextureBank.create(wrappedBackend, mockResources);

  // 1. Verify external NTC-sample owner flag bit (32) in SVT uniform table and SVT-owned bit (64) in PBR table.
  const svtHandle = await bank.registerMaterial({
    name: 'svt-owned-mat',
    svtEnabled: true,
    svtTileUrlTemplate: 'https://example.test/svt_{mip}_{tx}_{ty}.bin',
    albedoMips: [{ mip: 3, width: 512, height: 512, url: 'https://example.test/s.dds', format: 'bc7-srgb' }],
  });
  const svt = bank.svtBank!;
  const pbrWords = (bank as unknown as { _materialWords: Uint32Array })._materialWords;
  assert.equal(pbrWords[svtHandle.slot * 16 + 15]! & 64, 64, 'SVT material must set PBR SVT_OWNED bit 64');
  assert.equal(pbrWords[svtHandle.slot * 16 + 15]! & 32, 0, 'SVT material must not set PBR ACTIVE bit 32');

  svt.setExternalNtcOwner(77, true);
  const svtUints = (svt as unknown as { _uniformUints: Uint32Array })._uniformUints;
  assert.equal(svtUints[8 + 77 * 16 + 14]! & 32, 32, 'External NTC slot must set SVT NTC_OWNED bit 32');
  assert.equal(svtUints[8 + 78 * 16 + 14]! & 32, 0, 'Unclaimed slot must remain 0 for white-model fallback');
  svt.setExternalNtcOwner(77, false);
  assert.equal(svtUints[8 + 77 * 16 + 14]! & 32, 0);

  // 2. Verify single resetFrameCursor() across mixed SVT×NTC + whole-mip NTC decodes in one encoder.
  let resetCalls = 0;
  let svtDecodeCalls = 0;
  let mipDecodeCalls = 0;
  const mockDecoder = {
    resetFrameCursor: () => {
      resetCalls++;
    },
    encodeDecodeTile: () => {
      mipDecodeCalls++;
      return true;
    },
    encodeDecodePatchTile: () => {
      svtDecodeCalls++;
      return true;
    },
    scratchGpuBytes: 0,
    destroy: () => {},
  };
  const svtInternals = svt as unknown as {
    _materialsBySvtIdx: (
      | {
          residentTiles: Map<string, number>;
          ntcGpu: unknown;
          ptDirty: boolean;
          alive: boolean;
          ptMip0: Uint32Array;
        }
      | undefined
    )[];
    _poolSlots: {
      slotIndex: number;
      slotX: number;
      slotY: number;
      key: string | undefined;
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      lastUsedFrame: number;
    }[];
    _pendingNtcDecodes: {
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      key: string;
      patch?: unknown;
    }[];
    _pendingNtcKeys: Set<string>;
    _frameCounter: number;
  };
  const svtIdx = svt.getSvtLayerIndex(svtHandle.slot);
  const matEntry = svtInternals._materialsBySvtIdx[svtIdx]!;
  matEntry.ntcGpu = {
    header: { colorMips: [{ width: 4096, height: 4096, latentMip: 0 }] },
    firstResidentLatentMip: 255,
  };

  // Expand physical pool to ceiling (576 slots) and fill ALL slots so the incoming NTC tile MUST evict slot 0 (old tile [0,0]).
  (svt as unknown as { _growPhysicalPool: (side: number) => void })._growPhysicalPool(24);
  svtInternals._frameCounter = 100;
  for (let i = 0; i < svtInternals._poolSlots.length; i++) {
    const s = svtInternals._poolSlots[i]!;
    s.key = `${svtIdx}:0:${i & 31}:${i >>> 5}`;
    s.svtIdx = svtIdx;
    s.mip = 0;
    s.tx = i & 31;
    s.ty = i >>> 5;
    s.lastUsedFrame = i === 0 ? 1 : 99; // slot 0 is cold LRU victim; all others hot-locked!
    matEntry.residentTiles.set(s.key, i);
  }
  matEntry.ptDirty = true;
  (svt as unknown as { _rebuildDirtyPageTables: () => void })._rebuildDirtyPageTables();
  assert.notEqual(matEntry.ptMip0[0], 0x00ff0000, 'Old tile [0,0] must initially be mapped in page table');

  const newKey = `${svtIdx}:0:31:31`;
  matEntry.residentTiles.delete(newKey);
  svtInternals._pendingNtcDecodes.push({ svtIdx, mip: 0, tx: 31, ty: 31, key: newKey, patch: {} });
  svtInternals._pendingNtcKeys.add(newKey);

  // Queue a dummy whole-mip NTC decode alongside SVT NTC to verify single cursor reset.
  (bank as unknown as { _ntcDecoder: unknown; _ntcDecodeQueue: unknown[] })._ntcDecoder = mockDecoder;
  (bank as unknown as { _ntcDecodeQueue: unknown[] })._ntcDecodeQueue.push({
    entry: {
      alive: true,
      slot: 1,
      controller: new AbortController(),
      ntcGpu: {},
      residentDimension: 256,
      displayDimLog2: 8,
      baseColorFactor: [1, 1, 1, 1],
      roughnessFactor: 1,
      metallicFactor: 0,
      doubleSided: true,
      uvScaleOffset: [1, 1, 0, 0],
      svtEnabled: false,
      ntcMode: 'decode',
      hasAlbedo: false,
      hasArm: false,
      hasNormal: false,
      usesBcChannels: false,
      loading: true,
    },
    colorMipIndex: 0,
    nextDim: 256,
    targetArrayDim: 256,
    tileX: 0,
    tileY: 0,
  });

  writtenPtMip0.length = 0;
  const enc = wrappedBackend.device.createCommandEncoder();
  bank.encodeNtcDecodes(enc);
  assert.equal(resetCalls, 1, 'Shared NTC decoder cursor must reset exactly ONCE per frame');
  assert.equal(svtDecodeCalls, 1);
  assert.equal(mipDecodeCalls, 1);
  // 3. Evicted old tile [0,0] must ALREADY be unmapped from _pageTableTex before resolve runs!
  assert.ok(writtenPtMip0.length >= 1, 'Eviction must immediately refresh _pageTableTex before resolve');
  assert.equal(
    writtenPtMip0[writtenPtMip0.length - 1]![0],
    0x00ff0000,
    'Evicted slot [0,0] must fall back to 512px tail during the eviction frame'
  );

  // Rollback via settle(false) must restore old tile [0,0] cleanly!
  writtenPtMip0.length = 0;
  bank.settle(false);
  assert.ok(writtenPtMip0.length >= 1, 'settle(false) must restore evicted tile page-table entry');
  assert.notEqual(
    writtenPtMip0[writtenPtMip0.length - 1]![0],
    0x00ff0000,
    'Rolled-back eviction must restore old tile [0,0] in page table'
  );
  assert.ok(svtInternals._pendingNtcKeys.has(newKey), 'Rolled-back NTC tile must re-enter pending queue');

  // Re-encode and settle(true) must commit new tile [31,31] and remove old tile [0,0].
  bank.encodeNtcDecodes(wrappedBackend.device.createCommandEncoder());
  bank.settle(true);
  assert.equal(matEntry.residentTiles.has(`${svtIdx}:0:0:0`), false);
  assert.equal(matEntry.residentTiles.has(newKey), true);
  assert.notEqual(matEntry.ptMip0[31 * 32 + 31], 0x00ff0000);

  (bank as unknown as { _ntcDecoder: unknown })._ntcDecoder = undefined;
  bank.releaseMaterial(svtHandle);
  bank.destroy();
});

test('NaniteSvtBank dynamically grows and shrinks physical pool and tail layers with exact GPU VRAM accounting', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 128 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  let copyCount = 0;
  let destroyedTextures = 0;
  const origQueue = fixture.backend.device.queue;
  const wrappedDevice = new Proxy(fixture.backend.device, {
    get(target, prop) {
      if (prop === 'createTexture') {
        return (desc: GPUTextureDescriptor) =>
          ({
            label: desc.label ?? '',
            width: typeof desc.size === 'object' && 'width' in desc.size ? desc.size.width : 1,
            height: typeof desc.size === 'object' && 'height' in desc.size ? desc.size.height : 1,
            mipLevelCount: desc.mipLevelCount ?? 1,
            format: desc.format,
            createView: () => ({}),
            destroy: () => {
              destroyedTextures++;
            },
          }) as unknown as GPUTexture;
      }
      if (prop === 'createSampler') {
        return () => ({}) as unknown as GPUSampler;
      }
      if (prop === 'createCommandEncoder') {
        return () => ({
          copyTextureToTexture: () => {
            copyCount++;
          },
          finish: () => ({}),
        });
      }
      if (prop === 'queue') {
        return {
          ...origQueue,
          writeBuffer: origQueue.writeBuffer.bind(origQueue),
          writeTexture: () => {},
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const wrappedBackend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return wrappedDevice;
      }
      if (prop === 'supportedTextureCompressions') {
        return { bc: false, astc: false, etc2: false };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as unknown as typeof fixture.backend;

  const mockResources = {
    fetch() {
      return {
        id: 1,
        promise: Promise.resolve(new ArrayBuffer(0)),
        cancel() {},
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const bank = await NaniteTextureBank.create(wrappedBackend, mockResources);
  const svt = await bank.ensureSvtBank('rgba8');

  // 1. Standby empty SVT bank starts at 0 slots (4x4 dummy) and 0 reported VRAM.
  assert.equal(svt.poolSlotsCapacity, 0);
  assert.equal(svt.poolAtlasDimension, 4);
  assert.equal(svt.tailLayers, 1);
  assert.equal(svt.gpuBytes, 0);

  // 2. Registering 5 materials allocates EXACTLY 5 tail layers (~20.0 MiB RGBA8) instead of 16 layers (~64 MiB),
  //    while physical pool stays in standby (0 slots, ~0 MiB) until tiles are actually needed.
  const handles = [];
  for (let i = 0; i < 5; i++) {
    handles.push(
      await bank.registerMaterial({
        name: `mat_${i}`,
        svtEnabled: true,
        svtImageTileUrlTemplate: `https://example.test/mat_${i}_{mip}_{tx}_{ty}.bin`,
        preferCompressed: false,
      })
    );
  }
  assert.equal(svt.tailLayers, 5);
  assert.equal(svt.poolSlotsCapacity, 0);
  assert.equal(svt.poolAtlasDimension, 4);
  const standbyMiB = svt.gpuBytes / (1024 * 1024);
  assert.ok(
    standbyMiB > 19.5 && standbyMiB < 21.0,
    `Expected ~20.1 MiB tail-only standby, got ${standbyMiB.toFixed(2)}`
  );

  // 3. Incoming tiles grow physical pool on demand: 0 -> 64 (1088^2) -> 144 (1632^2) when hot slots exceed 64.
  const svtInternals = svt as unknown as {
    _materialsBySvtIdx: ({ residentTiles: Map<string, number>; ptMip0: Uint32Array } | undefined)[];
    _poolSlots: {
      slotIndex: number;
      slotX: number;
      slotY: number;
      key: string | undefined;
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      lastUsedFrame: number;
    }[];
    _pendingUploads: {
      kind: 'bc';
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      key: string;
      data: Uint8Array;
    }[];
    _frameCounter: number;
    _lastWantedCount: number;
  };
  const dummyTileData = new Uint8Array(34 * 34 * 16 * 3);
  svtInternals._frameCounter = 10;
  svtInternals._lastWantedCount = 12;
  svtInternals._pendingUploads.push({
    kind: 'bc',
    svtIdx: 0,
    mip: 0,
    tx: 1,
    ty: 2,
    key: '0:0:1:2',
    data: dummyTileData,
  });
  svt.pumpPhysicalUploads(1000);
  assert.equal(svt.poolSlotsCapacity, 64, 'First tile batch should grow pool to Tier 1 (8x8 = 64 slots)');
  assert.equal(svt.poolAtlasDimension, 8 * 136);
  const tier1MiB = svt.gpuBytes / (1024 * 1024);
  assert.ok(tier1MiB > 33.0 && tier1MiB < 35.0, `Expected ~33.6 MiB at Tier 1, got ${tier1MiB.toFixed(2)}`);

  // Fill remaining 63 slots as hot-locked and push 1 more tile -> must grow cleanly to Tier 2 (12x12 = 144 slots)
  // while preserving existing slot 0 coordinates via 3 single rect copies.
  const mat0 = svtInternals._materialsBySvtIdx[0]!;
  const origSlot0 = svtInternals._poolSlots[0]!;
  const origX = origSlot0.slotX;
  const origY = origSlot0.slotY;
  for (let i = 1; i < 64; i++) {
    const s = svtInternals._poolSlots[i]!;
    s.key = `0:0:${i & 31}:${i >>> 5}`;
    s.svtIdx = 0;
    s.mip = 0;
    s.tx = i & 31;
    s.ty = i >>> 5;
    s.lastUsedFrame = 10;
    mat0.residentTiles.set(s.key, i);
  }
  copyCount = 0;
  svtInternals._lastWantedCount = 70;
  svtInternals._pendingUploads.push({
    kind: 'bc',
    svtIdx: 0,
    mip: 0,
    tx: 20,
    ty: 20,
    key: '0:0:20:20',
    data: dummyTileData,
  });
  svt.pumpPhysicalUploads(1500);
  assert.equal(svt.poolSlotsCapacity, 144, 'Hot-locked overflow must grow to Tier 2 (12x12 = 144 slots)');
  assert.equal(svt.poolAtlasDimension, 12 * 136);
  assert.equal(copyCount, 3, 'Pool grow must copy existing atlas in 3 single channel rect copies');
  assert.equal(svtInternals._poolSlots[0]!.slotX, origX, 'Grow must preserve existing tile slotX');
  assert.equal(svtInternals._poolSlots[0]!.slotY, origY, 'Grow must preserve existing tile slotY');

  // 4. Hysteresis shrink: drop demand to 20 tiles (fits comfortably inside Tier 1: <= 46) -> compacts 144 -> 64.
  copyCount = 0;
  svtInternals._frameCounter = 60; // old frame=10 slots are now cold (> 32 frames)
  for (let i = 0; i < 20; i++) {
    svtInternals._poolSlots[i]!.lastUsedFrame = 60;
  }
  svtInternals._lastWantedCount = 20;
  svt.pumpPhysicalUploads(2000); // starts hysteresis timer
  assert.equal(svt.poolSlotsCapacity, 144, 'Must not shrink before hysteresis window elapses');
  svt.pumpPhysicalUploads(5600); // 3600ms >= 3500ms hysteresis -> shrink to Tier 1!
  assert.equal(svt.poolSlotsCapacity, 64, 'After hysteresis, pool must compact down to Tier 1 (64 slots)');
  assert.equal(svt.poolAtlasDimension, 8 * 136);
  assert.equal(mat0.residentTiles.size, 64, 'Compaction keeps the 64 hottest tiles');
  assert.equal(copyCount, 64 * 3, 'Compaction must preserve all 64 kept tiles across 3 channels');

  // 5. Pull far away (0 hot tiles, 0 wanted) -> after 3.5s hysteresis shrinks all the way back to standby (0 slots).
  svtInternals._frameCounter = 120;
  svtInternals._lastWantedCount = 0;
  svt.pumpPhysicalUploads(6000);
  assert.equal(svt.poolSlotsCapacity, 64);
  svt.pumpPhysicalUploads(9600);
  assert.equal(
    svt.poolSlotsCapacity,
    0,
    'Zero demand after hysteresis must reclaim pool back to standby (0 slots)'
  );
  assert.equal(svt.poolAtlasDimension, 4);
  assert.equal(mat0.residentTiles.size, 0);
  assert.equal(svt.gpuBytes / (1024 * 1024) < 21.0, true);

  // 6. clearPhysicalPool() immediately shrinks back to standby, and releasing all materials reclaims tail VRAM to 0.
  svtInternals._lastWantedCount = 10;
  svtInternals._pendingUploads.push({
    kind: 'bc',
    svtIdx: 0,
    mip: 0,
    tx: 3,
    ty: 3,
    key: '0:0:3:3',
    data: dummyTileData,
  });
  svt.pumpPhysicalUploads(10000);
  assert.equal(svt.poolSlotsCapacity, 64);
  svt.clearPhysicalPool();
  assert.equal(
    svt.poolSlotsCapacity,
    0,
    'clearPhysicalPool must immediately reclaim physical pool to 0 slots'
  );
  assert.equal(svt.poolAtlasDimension, 4);

  for (const h of handles) {
    bank.releaseMaterial(h);
  }
  assert.equal(svt.tailLayers, 1);
  assert.equal(svt.gpuBytes, 0, 'Releasing all SVT materials must reclaim tail & pool VRAM to 0');
  assert.ok(destroyedTextures >= 12, 'Old pool & tail textures must be explicitly destroyed on resize');
  bank.destroy();
});
