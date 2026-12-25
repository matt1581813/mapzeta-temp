import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
import { parseBcDds } from '../../../src/shared/textures/ddsReader.js';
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
import {
  MZCP_MAGIC,
  MZCP_VERSION,
  computeDirectoryClusterLodLevels,
  decodeCompactPageMzcp,
  readNanitePbrStreamManifest,
} from '../../../src/shared/nanite/NanitePbrStream.js';
import { NanitePbrPageStreamer } from '../../../src/render/features/virtualGeometry/unified/streaming/NanitePbrPageStreamer.js';
import { readModelOptions } from '../../../src/shared/protocol/ModelProtocol.js';
import type { PreparedGltfPbrModel } from '../../../src/shared/data/GltfPbrAsset.js';
import { GltfPbrModelRuntime } from '../../../src/render/features/model/GltfPbrModelRuntime.js';
import {
  ModelLoaderCoordinator,
  type ModelLoaderHost,
} from '../../../src/render/features/model/ModelLoaderCoordinator.js';
import {
  PBR_MODEL_FLAG_PREV_VALID,
  PBR_MODEL_FLAG_STATIONARY,
} from '../../../src/render/features/model/PbrModelProgram.js';
import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';
import type { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import { SvtTextureBank } from '../../../src/render/gpu/textures/svt/SvtTextureBank.js';
import { NaniteSvtBank } from '../../../src/render/features/virtualGeometry/unified/textures/svt/NaniteSvtBank.js';
import { SVT_FB_STRIDE, packSvtTileKey } from '../../../src/shared/textures/SvtTypes.js';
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
    targetMaxDimension: 8192,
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
          residentTiles: Map<number, number>;
          ntcGpu: unknown;
          ptDirtyMaxMip: number;
          alive: boolean;
          ptMip0: Uint32Array;
        }
      | undefined
    )[];
    _poolSlots: {
      slotIndex: number;
      slotX: number;
      slotY: number;
      key: number | undefined;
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
      key: number;
      patch?: unknown;
    }[];
    _pendingNtcKeys: Set<number>;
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
    s.key = packSvtTileKey(svtIdx, 0, i & 31, i >>> 5);
    s.svtIdx = svtIdx;
    s.mip = 0;
    s.tx = i & 31;
    s.ty = i >>> 5;
    s.lastUsedFrame = i === 0 ? 1 : 99; // slot 0 is cold LRU victim; all others hot-locked!
    matEntry.residentTiles.set(s.key, i);
  }
  matEntry.ptDirtyMaxMip = 0;
  (svt as unknown as { _rebuildDirtyPageTables: () => void })._rebuildDirtyPageTables();
  assert.notEqual(matEntry.ptMip0[0], 0x00ff0000, 'Old tile [0,0] must initially be mapped in page table');

  const newKey = packSvtTileKey(svtIdx, 0, 31, 31);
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
  assert.equal(matEntry.residentTiles.has(packSvtTileKey(svtIdx, 0, 0, 0)), false);
  assert.equal(matEntry.residentTiles.has(newKey), true);
  assert.notEqual(matEntry.ptMip0[31 * 64 + 31], 0x00ff0000);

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

  // 2. Registering 5 materials allocates EXACTLY 5 256px tail layers (~5.0 MiB RGBA8 + ~0.33 MiB 6-level page table)
  //    instead of 16x512 layers (~64 MiB), while physical pool stays in standby (0 slots, ~0 MiB) until tiles arrive.
  const handles = [];
  for (let i = 0; i < 5; i++) {
    handles.push(
      await bank.registerMaterial({
        name: `mat_${i}`,
        svtEnabled: true,
        targetMaxDimension: i === 0 ? 8192 : 4096,
        svtImageTileUrlTemplate: `https://example.test/mat_${i}_{mip}_{tx}_{ty}.bin`,
        preferCompressed: false,
      })
    );
  }
  assert.equal(svt.tailDimension, 256);
  assert.equal(svt.tailLayers, 5);
  assert.equal(svt.poolSlotsCapacity, 0);
  assert.equal(svt.poolAtlasDimension, 4);
  const standbyMiB = svt.gpuBytes / (1024 * 1024);
  assert.ok(
    standbyMiB > 5.0 && standbyMiB < 5.7,
    `Expected ~5.33 MiB 256px tail-only standby, got ${standbyMiB.toFixed(2)}`
  );

  // 3. Incoming tiles (including ptMip 4 = 512px) grow physical pool on demand: 0 -> 64 (1088^2) -> 144 (1632^2).
  const svtInternals = svt as unknown as {
    _materialsBySvtIdx: (
      { residentTiles: Map<number, number>; ptMip0: Uint32Array; ptMip4: Uint32Array } | undefined
    )[];
    _poolSlots: {
      slotIndex: number;
      slotX: number;
      slotY: number;
      key: number | undefined;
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
      key: number;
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
    mip: 4, // 512px paged tile (4x4 grid) cascades to 1K/2K/4K/8K!
    tx: 1,
    ty: 2,
    key: packSvtTileKey(0, 4, 1, 2),
    data: dummyTileData,
  });
  svt.pumpPhysicalUploads(1000);
  assert.equal(svt.poolSlotsCapacity, 64, 'First tile batch should grow pool to Tier 1 (8x8 = 64 slots)');
  assert.equal(svt.poolAtlasDimension, 8 * 136);
  const mat0 = svtInternals._materialsBySvtIdx[0]!;
  assert.notEqual(mat0.ptMip4[2 * 4 + 1], 0x00ff0000, '512px tile must populate ptMip4');
  assert.equal(
    mat0.ptMip0[32 * 64 + 16],
    mat0.ptMip4[2 * 4 + 1],
    '512px tile must cascade cleanly down to ptMip0 (8K) cells'
  );
  const diagTier1 = svt.inspectDiagnostics();
  assert.equal(diagTier1.tailDimension, 256);
  assert.equal(diagTier1.tiles512, 1);
  const tier1MiB = svt.gpuBytes / (1024 * 1024);
  assert.ok(tier1MiB > 18.4 && tier1MiB < 19.4, `Expected ~18.88 MiB at Tier 1, got ${tier1MiB.toFixed(2)}`);

  // Fill remaining 63 slots as hot-locked and push 1 more tile -> must grow cleanly to Tier 2 (12x12 = 144 slots)
  // while preserving existing slot 0 coordinates via 3 single rect copies.
  const origSlot0 = svtInternals._poolSlots[0]!;
  const origX = origSlot0.slotX;
  const origY = origSlot0.slotY;
  for (let i = 1; i < 64; i++) {
    const s = svtInternals._poolSlots[i]!;
    s.key = packSvtTileKey(0, 0, i & 31, i >>> 5);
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
    key: packSvtTileKey(0, 0, 20, 20),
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
  assert.equal(svt.gpuBytes / (1024 * 1024) < 5.8, true);

  // 6. clearPhysicalPool() immediately shrinks back to standby, and releasing all materials reclaims tail VRAM to 0.
  svtInternals._lastWantedCount = 10;
  svtInternals._pendingUploads.push({
    kind: 'bc',
    svtIdx: 0,
    mip: 0,
    tx: 3,
    ty: 3,
    key: packSvtTileKey(0, 0, 3, 3),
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

  // 7. Dense multi-texture oblique mode (tailDimension = 128): 5 RGBA8 tail layers use ~1.58 MiB, and ptMip 5 (256px) cascades cleanly!
  const svt128 = await bank.ensureSvtBank('rgba8', 128);
  assert.equal(svt128.tailDimension, 128);
  const denseHandles = [];
  for (let i = 0; i < 5; i++) {
    denseHandles.push(
      await bank.registerMaterial({
        name: `oblique_${i}`,
        svtEnabled: true,
        targetMaxDimension: i === 0 ? 8192 : 4096,
        svtTailDimension: 128,
        svtImageTileUrlTemplate: `https://example.test/oblique_${i}_{mip}_{tx}_{ty}.bin`,
        preferCompressed: false,
      })
    );
  }
  const denseStandbyMiB = svt128.gpuBytes / (1024 * 1024);
  assert.ok(
    denseStandbyMiB > 1.4 && denseStandbyMiB < 1.8,
    `Expected ~1.58 MiB 128px tail-only standby, got ${denseStandbyMiB.toFixed(2)}`
  );
  const svt128Internals = svt128 as unknown as {
    _materialsBySvtIdx: ({ ptMip0: Uint32Array; ptMip5: Uint32Array } | undefined)[];
    _pendingUploads: {
      kind: 'bc';
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      key: number;
      data: Uint8Array;
    }[];
  };
  svt128Internals._pendingUploads.push({
    kind: 'bc',
    svtIdx: 0,
    mip: 5, // 256px paged tile (2x2 grid)
    tx: 1,
    ty: 0,
    key: packSvtTileKey(0, 5, 1, 0),
    data: dummyTileData,
  });
  svt128.pumpPhysicalUploads(12000);
  const obliqueMat0 = svt128Internals._materialsBySvtIdx[0]!;
  assert.notEqual(
    obliqueMat0.ptMip5[1],
    0x00ff0000,
    '256px tile must populate ptMip5 when tailDimension=128'
  );
  assert.equal(
    obliqueMat0.ptMip0[32],
    obliqueMat0.ptMip5[1],
    '256px tile must cascade cleanly down to ptMip0 (8K) cells'
  );
  assert.equal(svt128.inspectDiagnostics().tiles256, 1);
  for (const h of denseHandles) {
    bank.releaseMaterial(h);
  }
  bank.destroy();
});

function makeMinimalPreparedGltf(materialNames: readonly string[]): PreparedGltfPbrModel {
  const idMat = new Float64Array(Matrix4.toArray(Matrix4.IDENTITY, new Array<number>(16)));
  return {
    geometries: [
      {
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
        normalsAndTangents: new Float32Array([0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1]),
        indices: new Uint16Array([0, 1, 2]),
        vertexCount: 3,
        indexCount: 3,
        minimum: [0, 0, 0],
        maximum: [1, 1, 0],
      },
    ],
    materials: materialNames.map((name, index) => ({
      index,
      name,
      baseColorFactor: [1, 1, 1, 1] as const,
      roughnessFactor: 0.8,
      metallicFactor: 0,
      normalScale: 1,
      doubleSided: false,
      translucent: false,
      albedo: undefined,
      arm: undefined,
      normal: undefined,
      ntc: undefined,
      jpegBlock: undefined,
    })),
    images: [],
    draws: materialNames.map((_, materialIndex) => ({
      geometryIndex: 0,
      materialIndex,
      worldMatrix: idMat,
      doubleSided: false,
    })),
    minimum: [0, 0, 0],
    maximum: [1, 1, 0],
  };
}

function createSvtCapableMockBackend(
  fixture: Awaited<ReturnType<typeof createNativeGeometryBackingFixture>>,
  bc: boolean
) {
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
      if (prop === 'createCommandEncoder') {
        return () => ({
          copyTextureToTexture: () => {},
          copyBufferToBuffer: () => {},
          clearBuffer: () => {},
          finish: () => ({}),
        });
      }
      if (prop === 'queue') {
        return {
          ...origQueue,
          writeBuffer: origQueue.writeBuffer.bind(origQueue),
          writeTexture: () => {},
          copyExternalImageToTexture: () => {},
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  return new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return wrappedDevice;
      }
      if (prop === 'supportedTextureCompressions') {
        return { bc, astc: false, etc2: false };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as unknown as typeof fixture.backend;
}

test('GltfPbrModelRuntime rolls back SVT slots on tail failure or abort and allows subsequent format switch (P0-1)', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
  });
  t.after(fixture.close);
  let releasePendingTail!: () => void;
  let startedAbortedTail = false;
  const mockResources = {
    fetch() {
      return { id: 1, promise: Promise.resolve(new ArrayBuffer(0)), cancel() {}, setPriority() {} };
    },
    decodeTexture(req: { readonly url?: string; readonly usage?: string }, signal?: AbortSignal) {
      const url = req.url ?? '';
      if (url.includes('fail_404')) {
        return {
          id: 2,
          promise: Promise.reject(new Error('HTTP 404')),
          cancel() {},
          setPriority() {},
        };
      }
      if (url.includes('hang_abort')) {
        startedAbortedTail = true;
        return {
          id: 3,
          promise: new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
            releasePendingTail = () => reject(new Error('Forced stop'));
          }),
          cancel() {},
          setPriority() {},
        };
      }
      const data = new Uint8Array(64 * 64 * 16);
      return {
        id: 4,
        promise: Promise.resolve({
          sourceKind: 'dds' as const,
          format: req.usage === 'normal' ? ('bc5-rg-unorm' as const) : ('bc7-rgba-unorm' as const),
          width: 256,
          height: 256,
          levels: [{ width: 256, height: 256, bytesPerRow: 64 * 16, rowsPerImage: 64, data }],
        }),
        cancel() {},
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const wrappedBackend = createSvtCapableMockBackend(fixture, true);

  const runtime = await GltfPbrModelRuntime.create(wrappedBackend, mockResources);
  const internals = runtime as unknown as {
    _svtBank: SvtTextureBank | undefined;
    _svtKeyToSlot: Map<string, number>;
    _svtSlotRefCounts: Int32Array;
    _usedSvtSlots: Uint8Array;
  };
  const identity = Matrix4.toArray(Matrix4.IDENTITY, new Array<number>(16));

  // 1. Mid-load 404 failure on material 2 must roll back material 1 & 3 SVT registrations completely.
  await assert.rejects(
    runtime.mountModel({
      modelId: 1,
      baseUrl: 'https://example.test/fort/',
      prepared: makeMinimalPreparedGltf(['wall', 'trim', 'plaster']),
      descriptor: {
        textureMode: 'svt',
        svt: { enabled: true, virtualDimension: 8192, tailDimension: 256, tileCodec: 'dds-zstd' },
        materialOverrides: [
          {
            materialName: 'wall',
            codec: 'svt',
            svtTileCodec: 'dds-zstd',
            albedoUrl: 'wall_diff.dds.zst',
            armUrl: 'wall_arm.dds.zst',
            normalUrl: 'wall_nor.dds.zst',
          },
          {
            materialName: 'trim',
            codec: 'svt',
            svtTileCodec: 'dds-zstd',
            albedoUrl: 'fail_404.dds.zst',
            armUrl: 'trim_arm.dds.zst',
            normalUrl: 'trim_nor.dds.zst',
          },
          {
            materialName: 'plaster',
            codec: 'svt',
            svtTileCodec: 'dds-zstd',
            albedoUrl: 'plaster_diff.dds.zst',
            armUrl: 'plaster_arm.dds.zst',
            normalUrl: 'plaster_nor.dds.zst',
          },
        ],
      },
      modelMatrix: identity,
      scale: 1,
      show: true,
      cacheBinding: undefined,
      signal: new AbortController().signal,
    }),
    /HTTP 404/
  );
  assert.equal(internals._svtBank?.hasActiveMaterials, false, '404 failure must not leak SVT materials');
  assert.equal(internals._svtKeyToSlot.size, 0, '404 failure must clear _svtKeyToSlot');
  assert.equal(
    internals._usedSvtSlots.reduce((a, b) => a + b, 0),
    0,
    '404 failure must release all _usedSvtSlots'
  );
  assert.equal(
    internals._svtSlotRefCounts.reduce((a, b) => a + b, 0),
    0,
    '404 failure must zero all _svtSlotRefCounts'
  );

  // 2. Abort mid-load must also roll back cleanly and allow switching poolFormat (bc7-bc5 -> rgba8).
  const abortCtrl = new AbortController();
  const mountPromise = runtime.mountModel({
    modelId: 2,
    baseUrl: 'https://example.test/fort/',
    prepared: makeMinimalPreparedGltf(['wall', 'trim']),
    descriptor: {
      textureMode: 'svt',
      svt: { enabled: true, virtualDimension: 8192, tailDimension: 256, tileCodec: 'dds-zstd' },
      materialOverrides: [
        {
          materialName: 'wall',
          codec: 'svt',
          svtTileCodec: 'dds-zstd',
          albedoUrl: 'wall_diff.dds.zst',
          armUrl: 'wall_arm.dds.zst',
          normalUrl: 'wall_nor.dds.zst',
        },
        {
          materialName: 'trim',
          codec: 'svt',
          svtTileCodec: 'dds-zstd',
          albedoUrl: 'hang_abort.dds.zst',
          armUrl: 'trim_arm.dds.zst',
          normalUrl: 'trim_nor.dds.zst',
        },
      ],
    },
    modelMatrix: identity,
    scale: 1,
    show: true,
    cacheBinding: undefined,
    signal: abortCtrl.signal,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(startedAbortedTail, true);
  abortCtrl.abort(new Error('User switched mode'));
  await assert.rejects(mountPromise);
  releasePendingTail?.();
  assert.equal(internals._svtBank?.hasActiveMaterials, false, 'Abort must not leak SVT materials');
  assert.equal(internals._svtKeyToSlot.size, 0);
  assert.equal(
    internals._usedSvtSlots.reduce((a, b) => a + b, 0),
    0
  );
  internals._svtBank?.setPoolFormat('rgba8');
  assert.equal(internals._svtBank?.poolFormat, 'rgba8');
  runtime.destroy();
});

test('GltfPbrModelRuntime evaluates current-frame stationary/convention live against baseView and reports dynamic motion (P0-2)', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
  });
  t.after(fixture.close);
  const mockResources = {
    fetch() {
      return { id: 1, promise: Promise.resolve(new ArrayBuffer(0)), cancel() {}, setPriority() {} };
    },
  } as unknown as ResourceClient;
  const runtime = await GltfPbrModelRuntime.create(
    createSvtCapableMockBackend(fixture, false),
    mockResources
  );
  const identity = Matrix4.toArray(Matrix4.IDENTITY, new Array<number>(16));
  const mounted = await runtime.mountModel({
    modelId: 10,
    baseUrl: 'https://example.test/',
    prepared: makeMinimalPreparedGltf(['plain']),
    descriptor: {},
    modelMatrix: identity,
    scale: 1,
    show: true,
    cacheBinding: undefined,
    signal: new AbortController().signal,
  });

  const makeView = (
    tx: number,
    depthConvention: FrameView['depthConvention'] = 'reverse-z-infinite-perspective'
  ): FrameView => {
    const viewMatrix = Matrix4.fromTranslation(new Cartesian3(tx, 0, -10));
    const projection = Matrix4.clone(Matrix4.IDENTITY);
    const relativeViewProjection = Matrix4.clone(projection);
    return {
      viewMatrix,
      projection,
      relativeViewProjection,
      positionWC: new Cartesian3(-tx, 0, 10),
      positionHigh: [-tx, 0, 10, 0],
      positionLow: [0, 0, 0, 0],
      depthConvention,
      jitterUv: [0.001, -0.002],
      viewRevision: 1,
      projectionRevision: 1,
    } as unknown as FrameView;
  };

  const base0 = makeView(0);
  const mockHistory = {
    valid: true,
    stationary: true, // Stale value from previous frame BEFORE temporal.beginFrame() runs!
    depthConvention: 'reverse-z-infinite-perspective' as FrameView['depthConvention'],
    previousView: Matrix4.clone(base0.viewMatrix),
    previousProjection: Matrix4.clone(base0.projection),
    previousRelativeViewProjection: Matrix4.clone(base0.relativeViewProjection),
    previousCameraHigh: new Float64Array([0, 0, 10, 0]),
    previousCameraLow: new Float64Array([0, 0, 0, 0]),
  };
  const mockTemporal = {
    history: mockHistory,
    jitter: { uv: new Float64Array([0.001, -0.002]) },
  } as unknown as TemporalGeometry;

  const internals = runtime as unknown as {
    _viewFloats: Float32Array;
    _drawUniformStaging: ArrayBuffer;
  };
  const drawFlags = (): number => new Uint32Array(internals._drawUniformStaging)[68]!;

  // Frame 0: first frame of newly mounted draw -> hasPrev=false, settle(true) commits prev pose.
  runtime.prepareFrame(base0, 1, mockTemporal, base0);
  assert.equal((drawFlags() & PBR_MODEL_FLAG_PREV_VALID) !== 0, false);
  assert.equal((drawFlags() & PBR_MODEL_FLAG_STATIONARY) !== 0, false);
  runtime.settle(true);

  // Frame 1: truly stationary camera + unmoved model -> stationary=true & PBR_MODEL_FLAG_STATIONARY set.
  runtime.prepareFrame(base0, 1, mockTemporal, base0);
  assert.equal(internals._viewFloats[50], 1, 'validPrev=1');
  assert.equal(internals._viewFloats[51], 1, 'cameraStationary=1 on truly stationary frame');
  assert.equal((drawFlags() & PBR_MODEL_FLAG_STATIONARY) !== 0, true);
  assert.equal(runtime.hasDynamicMotion, false);
  runtime.settle(true);

  // Frame 2 (P0-2 core repro): camera MOVES (tx=0.12) while temporal.history.stationary is STILL stale `true`!
  const movedBase = makeView(0.12);
  runtime.prepareFrame(movedBase, 1, mockTemporal, movedBase);
  assert.equal(internals._viewFloats[50], 1, 'history still valid across translation');
  assert.equal(
    internals._viewFloats[51],
    0,
    'cameraStationary MUST be 0 immediately on first moving frame despite stale history.stationary=true'
  );
  assert.equal(
    (drawFlags() & PBR_MODEL_FLAG_STATIONARY) !== 0,
    false,
    'PBR_MODEL_FLAG_STATIONARY MUST NOT be set on first moving frame'
  );
  runtime.settle(true);

  // Frame 3: perspective -> orthographic switch while temporal.history.valid is still stale `true`.
  const orthoBase = makeView(0, 'reverse-z-finite-orthographic');
  runtime.prepareFrame(orthoBase, 1, mockTemporal, orthoBase);
  assert.equal(
    internals._viewFloats[50],
    0,
    'validPrev MUST be 0 immediately on depthConvention switch before temporal.beginFrame()'
  );
  assert.equal(internals._viewFloats[51], 0);
  runtime.settle(true);

  // Frame 4: camera stationary, model calls setPlacement() -> must clear stationary & report hasDynamicMotion=true.
  const shiftedMat = Matrix4.toArray(
    Matrix4.fromTranslation(new Cartesian3(0.5, 0, 0)),
    new Array<number>(16)
  );
  mounted.setPlacement(shiftedMat, 1);
  runtime.prepareFrame(base0, 1, mockTemporal, base0);
  assert.equal(runtime.hasDynamicMotion, true, 'Moved glTF PBR model must report hasDynamicMotion=true');
  assert.equal((drawFlags() & PBR_MODEL_FLAG_PREV_VALID) !== 0, true);
  assert.equal((drawFlags() & PBR_MODEL_FLAG_STATIONARY) !== 0, false);
  // Aborted frame (settle(false)) must preserve movedSinceCommit for retry!
  runtime.settle(false);
  runtime.prepareFrame(base0, 1, mockTemporal, base0);
  assert.equal(runtime.hasDynamicMotion, true, 'settle(false) must preserve dynamic motion flag for retry');
  runtime.settle(true);
  // Next stationary frame after accepted submit returns to stationary.
  runtime.prepareFrame(base0, 1, mockTemporal, base0);
  assert.equal(runtime.hasDynamicMotion, false);
  assert.equal((drawFlags() & PBR_MODEL_FLAG_STATIONARY) !== 0, true);
  runtime.settle(true);

  mounted.destroy();
  runtime.destroy();
});

test('SvtTextureBank._allocateSlot enforces UE5 Active-Lock Pin Guard under full 576-slot hot load (P0-3)', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
  });
  t.after(fixture.close);
  const mockResources = {
    fetch() {
      return { id: 1, promise: Promise.resolve(new ArrayBuffer(0)), cancel() {}, setPriority() {} };
    },
  } as unknown as ResourceClient;
  const svtBank = await SvtTextureBank.create(
    createSvtCapableMockBackend(fixture, true),
    mockResources,
    'bc7-bc5',
    256
  );
  svtBank.registerMaterial({
    slot: 0,
    name: 'wall_8k',
    tileCodec: 'dds-zstd',
    virtualDimension: 8192,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.8,
    metallicFactor: 0,
    doubleSided: false,
    tileUrlTemplate: 'https://example.test/m{mip}_{x}_{y}.svt',
  });

  const internals = svtBank as unknown as {
    _frameCounter: number;
    _growPhysicalPool(side: number): void;
    _poolSlots: {
      slotIndex: number;
      key: number | undefined;
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      lastUsedFrame: number;
    }[];
    _materialsBySvtIdx: ({ residentTiles: Map<number, number> } | undefined)[];
    _pendingUploads: {
      kind: 'packedBc';
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      key: number;
      data: Uint8Array;
    }[];
  };
  internals._growPhysicalPool(24); // Full 576-slot ceiling
  assert.equal(internals._poolSlots.length, 576);
  internals._frameCounter = 100;
  const mat0 = internals._materialsBySvtIdx[0]!;
  for (let i = 0; i < 576; i++) {
    const s = internals._poolSlots[i]!;
    const tx = i & 63;
    const ty = i >>> 6;
    const key = packSvtTileKey(0, 0, tx, ty);
    s.key = key;
    s.svtIdx = 0;
    s.mip = 0;
    s.tx = tx;
    s.ty = ty;
    s.lastUsedFrame = 95; // Hot-locked within ACTIVE_LOCK_FRAMES (32): 95 >= 101 - 32
    mat0.residentTiles.set(key, i);
  }

  const dummyBcPacket = new Uint8Array(34 * 34 * 16 * 3);
  const key6363 = packSvtTileKey(0, 0, 63, 63);
  internals._pendingUploads.push({
    kind: 'packedBc',
    svtIdx: 0,
    mip: 0,
    tx: 63,
    ty: 63,
    key: key6363,
    data: dummyBcPacket,
  });
  svtBank.prepareFrame(); // frameCounter becomes 101, lockCutoff = 69 -> all 576 slots hot-locked!
  let diag = svtBank.inspectDiagnostics();
  assert.equal(diag.tileEvictions, 0, 'All-hot 576 pool must NOT evict any active-locked visible tile');
  assert.equal(mat0.residentTiles.has(key6363), false);
  assert.equal(mat0.residentTiles.size, 576);

  // Cool down slot #7 below lockCutoff (68 < 102 - 32 = 70) -> ONLY slot #7 may be evicted.
  const coldKey = internals._poolSlots[7]!.key!;
  internals._poolSlots[7]!.lastUsedFrame = 68;
  internals._pendingUploads.push({
    kind: 'packedBc',
    svtIdx: 0,
    mip: 0,
    tx: 63,
    ty: 63,
    key: key6363,
    data: dummyBcPacket,
  });
  svtBank.prepareFrame(); // frameCounter becomes 102, lockCutoff = 70
  diag = svtBank.inspectDiagnostics();
  assert.equal(diag.tileEvictions, 1, 'Exactly one cold slot must be evicted');
  assert.equal(mat0.residentTiles.has(coldKey), false, 'Cold slot #7 was evicted');
  assert.equal(mat0.residentTiles.get(key6363), 7, 'New tile placed into evicted cold slot #7');
  assert.equal(mat0.residentTiles.size, 576);
  svtBank.destroy();
});

test('SvtTextureBank resolves live tail texture after concurrent resize and guards abort/clear/unmap (P1-1 & P1-5)', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
  });
  t.after(fixture.close);

  const destroyedSet = new Set<object>();
  let copiedToDestroyed = false;
  let copyCount = 0;
  const origQueue = fixture.backend.device.queue;
  const wrappedDevice = new Proxy(fixture.backend.device, {
    get(target, prop) {
      if (prop === 'createTexture') {
        return (desc: GPUTextureDescriptor) => {
          const tex = {
            label: desc.label ?? '',
            width: typeof desc.size === 'object' && 'width' in desc.size ? desc.size.width : 1,
            height: typeof desc.size === 'object' && 'height' in desc.size ? desc.size.height : 1,
            mipLevelCount: desc.mipLevelCount ?? 1,
            format: desc.format,
            createView: () => ({}),
            destroy: () => {
              destroyedSet.add(tex);
            },
          };
          return tex as unknown as GPUTexture;
        };
      }
      if (prop === 'createSampler') {
        return () => ({}) as unknown as GPUSampler;
      }
      if (prop === 'createCommandEncoder') {
        return () => ({
          copyTextureToTexture: (_src: unknown, dst: { texture: object }) => {
            copyCount++;
            if (destroyedSet.has(dst.texture)) {
              copiedToDestroyed = true;
            }
          },
          copyBufferToBuffer: () => {},
          clearBuffer: () => {},
          finish: () => ({}),
        });
      }
      if (prop === 'queue') {
        return {
          ...origQueue,
          writeBuffer: origQueue.writeBuffer.bind(origQueue),
          writeTexture: () => {},
          copyExternalImageToTexture: () => {},
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const backend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return wrappedDevice;
      }
      if (prop === 'createTextureResource') {
        return (desc: GPUTextureDescriptor) => wrappedDevice.createTexture(desc);
      }
      if (prop === 'releaseTextureResource') {
        return (tex: GPUTexture) => tex.destroy();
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
      return { id: 1, promise: Promise.resolve(new ArrayBuffer(0)), cancel() {}, setPriority() {} };
    },
  } as unknown as ResourceClient;

  const svtBank = await SvtTextureBank.create(backend, mockResources, 'rgba8', 256);
  svtBank.registerMaterial({
    slot: 0,
    name: 'mat0',
    tileCodec: 'image',
    virtualDimension: 4096,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.8,
    metallicFactor: 0,
    doubleSided: false,
    tileUrlTemplate: 'https://example.test/m{mip}_{x}_{y}.wbin',
  });

  // P1-1: Suspend _uploadBitmapTailChannel inside _mipmapGenerator.prepare while concurrent registerMaterial resizes tail arrays!
  const internals = svtBank as unknown as {
    _mipmapGenerator: {
      prepare(opts: { texture: GPUTexture; signal: AbortSignal }): Promise<object>;
      encode(): void;
      release(): void;
    };
    _materialsBySvtIdx: (
      | {
          svtIdx: number;
          alive: boolean;
          ptMip0: Uint32Array;
          ptMip1: Uint32Array;
        }
      | undefined
    )[];
    _uploadBitmapTailChannel(
      bmp: ImageBitmap,
      channel: 'albedo' | 'arm' | 'normal',
      entry: object,
      srgb: boolean,
      signal: AbortSignal
    ): Promise<void>;
    _pendingUploads: {
      kind: 'packedBc';
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      key: number;
      data: Uint8Array;
    }[];
    _uniformU32: Uint32Array;
    _frameCounter: number;
    _readbackMapped: [boolean, boolean];
    _consumeReadbackAsync(rbIdx: number, rbBuf: GPUBuffer): Promise<void>;
    _processFeedbackData(data: Uint32Array): void;
  };
  let resumePrepare!: () => void;
  internals._mipmapGenerator = {
    prepare: () =>
      new Promise<object>((resolve) => {
        resumePrepare = () => resolve({});
      }),
    encode: () => {},
    release: () => {},
    destroy: () => {},
  } as unknown as typeof internals._mipmapGenerator;
  const fakeBmp = { width: 256, height: 256, close() {} } as unknown as ImageBitmap;
  const uploadPromise = internals._uploadBitmapTailChannel(
    fakeBmp,
    'albedo',
    internals._materialsBySvtIdx[0]!,
    true,
    new AbortController().signal
  );
  // Trigger tail array resize (1 -> 2 layers), destroying old _tailAlbedoTex while upload is suspended!
  svtBank.registerMaterial({
    slot: 1,
    name: 'mat1',
    tileCodec: 'image',
    virtualDimension: 4096,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.8,
    metallicFactor: 0,
    doubleSided: false,
  });
  resumePrepare();
  await uploadPromise;
  assert.ok(copyCount > 0, 'Bitmap tail mip copies must execute');
  assert.equal(
    copiedToDestroyed,
    false,
    'P1-1: Must copy into live resized tail texture, never destroyed old texture'
  );

  // P1-5A: Abort before encodeFeedbackReadback() must roll back _frameCounter and keep SVT_PT_FLAG_FRESH intact!
  internals._pendingUploads.push({
    kind: 'packedBc',
    svtIdx: 0,
    mip: 1,
    tx: 0,
    ty: 0,
    key: packSvtTileKey(0, 1, 0, 0),
    data: new Uint8Array(34 * 34 * 16 * 3),
  });
  svtBank.prepareFrame(); // frameCounter=1, tile uploaded with FRESH bit 0x00100000
  assert.equal((internals._materialsBySvtIdx[0]!.ptMip1[0]! & 0x00100000) !== 0, true);
  svtBank.settle(false); // Abort WITHOUT calling encodeFeedbackReadback!
  assert.equal(
    internals._frameCounter,
    0,
    'P1-5A: settle(false) must roll back _frameCounter even before encodeFeedbackReadback'
  );
  svtBank.prepareFrame(); // Retry frame 1 -> FRESH bit must still be preserved!
  assert.equal((internals._materialsBySvtIdx[0]!.ptMip1[0]! & 0x00100000) !== 0, true);
  svtBank.settle(true); // Now submit succeeds
  svtBank.prepareFrame(); // Frame 2 -> FRESH bit expires cleanly!
  assert.equal((internals._materialsBySvtIdx[0]!.ptMip1[0]! & 0x00100000) !== 0, false);
  svtBank.settle(true);

  // P1-5B: clearPhysicalPool() must assert 1-frame poolResetFresh bit (debugFlags.x & 2) then auto-clear!
  svtBank.clearPhysicalPool();
  svtBank.prepareFrame();
  assert.equal(
    (internals._uniformU32[0]! & 2) !== 0,
    true,
    'P1-5B: frame after clearPhysicalPool must set debugFlags.x bit 1'
  );
  svtBank.settle(true);
  svtBank.prepareFrame();
  assert.equal(
    (internals._uniformU32[0]! & 2) !== 0,
    false,
    'P1-5B: subsequent frame must clear debugFlags.x bit 1'
  );
  svtBank.settle(true);

  // P1-5C: Exception inside _processFeedbackData must still call rbBuf.unmap() in finally!
  let unmapped = false;
  const fakeRb = {
    mapAsync: async () => {},
    getMappedRange: () => new ArrayBuffer(16),
    unmap: () => {
      unmapped = true;
    },
  } as unknown as GPUBuffer;
  internals._readbackMapped[0] = true;
  internals._processFeedbackData = () => {
    throw new Error('Synthetic readback error');
  };
  await internals._consumeReadbackAsync(0, fakeRb);
  assert.equal(unmapped, true, 'P1-5C: rbBuf.unmap() must run even when feedback processing throws');
  assert.equal(internals._readbackMapped[0], false);
  svtBank.destroy();
});

test('GltfPbrModelRuntime resets tailDimension to default 256, guards cross-format clash, and recovers _svtBankPromise on failure (P1-3)', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
  });
  t.after(fixture.close);

  const mockResources = {
    fetch() {
      return { id: 1, promise: Promise.resolve(new ArrayBuffer(0)), cancel() {}, setPriority() {} };
    },
    decodeTexture(req: { readonly usage?: string }) {
      const data = new Uint8Array(64 * 64 * 16);
      return {
        id: 1,
        promise: Promise.resolve({
          sourceKind: 'dds' as const,
          format: req.usage === 'normal' ? ('bc5-rg-unorm' as const) : ('bc7-rgba-unorm' as const),
          width: 256,
          height: 256,
          levels: [
            { width: 256, height: 256, bytesPerRow: 64 * 16, rowsPerImage: 64, data },
            {
              width: 128,
              height: 128,
              bytesPerRow: 32 * 16,
              rowsPerImage: 32,
              data: new Uint8Array(32 * 32 * 16),
            },
          ],
        }),
        cancel() {},
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const runtime = await GltfPbrModelRuntime.create(createSvtCapableMockBackend(fixture, true), mockResources);
  const identity = Matrix4.toArray(Matrix4.IDENTITY, new Array<number>(16));
  const bcOverrides = [
    {
      materialName: 'wall',
      codec: 'svt' as const,
      svtTileCodec: 'dds-zstd' as const,
      albedoUrl: 'wall_diff.dds.zst',
      armUrl: 'wall_arm.dds.zst',
      normalUrl: 'wall_nor.dds.zst',
    },
  ];

  // 1. Mount tail=128 -> verify 128 -> reject incompatible concurrent rgba8 image SVT -> destroy -> mount omitted tail -> resets to 256!
  const m128 = await runtime.mountModel({
    modelId: 101,
    baseUrl: 'https://example.test/fort/',
    prepared: makeMinimalPreparedGltf(['wall']),
    descriptor: {
      textureMode: 'svt',
      svt: { enabled: true, virtualDimension: 8192, tailDimension: 128, tileCodec: 'dds-zstd' },
      materialOverrides: bcOverrides,
    },
    modelMatrix: identity,
    scale: 1,
    show: true,
    cacheBinding: undefined,
    signal: new AbortController().signal,
  });
  assert.equal(runtime.inspectDiagnostics().svt?.tailDimension, 128);

  await assert.rejects(
    runtime.mountModel({
      modelId: 102,
      baseUrl: 'https://example.test/fort/',
      prepared: makeMinimalPreparedGltf(['wall']),
      descriptor: {
        textureMode: 'svt',
        svt: { enabled: true, virtualDimension: 8192, tileCodec: 'image' },
        materialOverrides: [
          {
            materialName: 'wall',
            codec: 'svt',
            svtTileCodec: 'image',
            albedoUrl: 'wall_diff.webp',
            armUrl: 'wall_arm.webp',
            normalUrl: 'wall_nor.webp',
          },
        ],
      },
      modelMatrix: identity,
      scale: 1,
      show: true,
      cacheBinding: undefined,
      signal: new AbortController().signal,
    }),
    /pool format "rgba8" while active SVT models use "bc7-bc5"/
  );
  m128.destroy();

  const mDefault = await runtime.mountModel({
    modelId: 103,
    baseUrl: 'https://example.test/fort/',
    prepared: makeMinimalPreparedGltf(['wall']),
    descriptor: {
      textureMode: 'svt',
      svt: { enabled: true, virtualDimension: 8192, tileCodec: 'dds-zstd' },
      materialOverrides: bcOverrides,
    },
    modelMatrix: identity,
    scale: 1,
    show: true,
    cacheBinding: undefined,
    signal: new AbortController().signal,
  });
  assert.equal(
    runtime.inspectDiagnostics().svt?.tailDimension,
    256,
    'P1-3: omitting tailDimension after a 128px model must reset SvtTextureBank back to default 256px'
  );
  mDefault.destroy();

  // 2. Transient failure during _ensureSvtBank() must clear _svtBankPromise so subsequent mount recovers!
  const runtime2 = await GltfPbrModelRuntime.create(
    createSvtCapableMockBackend(fixture, true),
    mockResources
  );
  const origRegister = runtime2.program.registerSvtVariant.bind(runtime2.program);
  let failOnce = true;
  runtime2.program.registerSvtVariant = async (layout) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('Transient shader compile error');
    }
    return origRegister(layout);
  };
  await assert.rejects(
    runtime2.mountModel({
      modelId: 201,
      baseUrl: 'https://example.test/fort/',
      prepared: makeMinimalPreparedGltf(['wall']),
      descriptor: {
        textureMode: 'svt',
        svt: { enabled: true, virtualDimension: 8192, tileCodec: 'dds-zstd' },
        materialOverrides: bcOverrides,
      },
      modelMatrix: identity,
      scale: 1,
      show: true,
      cacheBinding: undefined,
      signal: new AbortController().signal,
    }),
    /Transient shader compile error/
  );
  const recovered = await runtime2.mountModel({
    modelId: 202,
    baseUrl: 'https://example.test/fort/',
    prepared: makeMinimalPreparedGltf(['wall']),
    descriptor: {
      textureMode: 'svt',
      svt: { enabled: true, virtualDimension: 8192, tileCodec: 'dds-zstd' },
      materialOverrides: bcOverrides,
    },
    modelMatrix: identity,
    scale: 1,
    show: true,
    cacheBinding: undefined,
    signal: new AbortController().signal,
  });
  assert.equal(runtime2.inspectDiagnostics().svt?.tailDimension, 256);
  recovered.destroy();
  runtime.destroy();
  runtime2.destroy();
});

test('SvtTextureBank & NaniteSvtBank apply OPT-H3 split uniform writes, OPT-H4 incremental page-table uploads, and OPT-M2 active-trimmed feedback readback', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
  });
  t.after(fixture.close);

  interface WriteBufRec {
    buf: GPUBuffer;
    offset: number;
    byteLength: number;
  }
  interface WriteTexRec {
    label: string;
    mipLevel: number;
    z: number;
  }
  const writeBufCalls: WriteBufRec[] = [];
  const writeTexCalls: WriteTexRec[] = [];
  const copyBufSizes: number[] = [];
  const clearBufSizes: number[] = [];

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
      if (prop === 'createCommandEncoder') {
        return () => ({
          beginComputePass: () => ({
            setPipeline: () => {},
            setBindGroup: () => {},
            dispatchWorkgroups: () => {},
            end: () => {},
          }),
          copyTextureToTexture: () => {},
          copyBufferToBuffer: (_src: unknown, _so: number, _dst: unknown, _do: number, size: number) => {
            copyBufSizes.push(size);
          },
          clearBuffer: (_buf: unknown, _off: number, size: number) => {
            clearBufSizes.push(size);
          },
          finish: () => ({}),
        });
      }
      if (prop === 'queue') {
        return {
          ...origQueue,
          writeBuffer: (
            buf: GPUBuffer,
            offset: number,
            data: ArrayBufferView | ArrayBuffer,
            dataOffset = 0,
            size?: number
          ) => {
            const elemBytes = ArrayBuffer.isView(data)
              ? 'BYTES_PER_ELEMENT' in data && typeof data.BYTES_PER_ELEMENT === 'number'
                ? data.BYTES_PER_ELEMENT
                : 1
              : 1;
            const byteLen = size !== undefined ? size * elemBytes : data.byteLength - dataOffset * elemBytes;
            writeBufCalls.push({ buf, offset, byteLength: byteLen });
            origQueue.writeBuffer(buf, offset, data as BufferSource, dataOffset, size);
          },
          writeTexture: (dst: {
            readonly texture?: { readonly label?: string };
            readonly mipLevel?: number;
            readonly origin?: { readonly z?: number };
          }) => {
            writeTexCalls.push({
              label: dst.texture?.label ?? '',
              mipLevel: dst.mipLevel ?? 0,
              z: dst.origin?.z ?? 0,
            });
          },
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const backend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return wrappedDevice;
      }
      if (prop === 'createTextureResource') {
        return (desc: GPUTextureDescriptor) => wrappedDevice.createTexture(desc);
      }
      if (prop === 'releaseTextureResource') {
        return (tex: GPUTexture) => tex.destroy();
      }
      if (prop === 'supportedTextureCompressions') {
        return { bc: true, astc: false, etc2: false };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as unknown as typeof fixture.backend;
  const mockResources = {
    fetch() {
      return { id: 1, promise: Promise.resolve(new ArrayBuffer(0)), cancel() {}, setPriority() {} };
    },
  } as unknown as ResourceClient;

  // --- A. SvtTextureBank ---
  const svtBank = await SvtTextureBank.create(backend, mockResources, 'bc7-bc5', 256);
  svtBank.registerMaterial({
    slot: 0,
    name: 'mat4k',
    tileCodec: 'dds-zstd',
    virtualDimension: 4096,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.8,
    metallicFactor: 0,
    doubleSided: false,
    tileUrlTemplate: 'https://example.test/m4k_{mip}_{x}_{y}.svt',
  });
  svtBank.registerMaterial({
    slot: 1,
    name: 'mat8k',
    tileCodec: 'dds-zstd',
    virtualDimension: 8192,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.8,
    metallicFactor: 0,
    doubleSided: false,
    tileUrlTemplate: 'https://example.test/m8k_{mip}_{x}_{y}.svt',
  });
  svtBank.prepareFrame();
  svtBank.settle(true);

  // OPT-H3: steady-state frame must upload ONLY 32-byte header, never the full 16 KiB material table.
  const svtInternals = svtBank as unknown as {
    _uniformBuffer: GPUBuffer;
    _frameCounter: number;
    _pendingUploads: {
      kind: 'packedBc';
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      key: number;
      data: Uint8Array;
    }[];
  };
  writeBufCalls.length = 0;
  svtBank.prepareFrame();
  const svtUniformWrites = writeBufCalls.filter((c) => c.buf === svtInternals._uniformBuffer);
  assert.equal(svtUniformWrites.length, 1);
  assert.equal(svtUniformWrites[0]!.offset, 0);
  assert.equal(svtUniformWrites[0]!.byteLength, 32, 'OPT-H3: SvtTextureBank steady-state write must be 32 B');
  svtBank.settle(true);

  // OPT-H4: 4K material skips mip 0 & mip 5; 8K mip-0 upload & fresh-expire upload ONLY mip 0.
  const dummyBc = new Uint8Array(34 * 34 * 16 * 3);
  writeTexCalls.length = 0;
  svtInternals._pendingUploads.push({
    kind: 'packedBc',
    svtIdx: 0, // 4K
    mip: 3, // 1K -> cascades 3, 2, 1 only (skips 0, 4, 5)
    tx: 1,
    ty: 1,
    key: packSvtTileKey(0, 3, 1, 1),
    data: dummyBc,
  });
  svtInternals._pendingUploads.push({
    kind: 'packedBc',
    svtIdx: 1, // 8K
    mip: 0, // 8K -> writes mip 0 only
    tx: 2,
    ty: 3,
    key: packSvtTileKey(1, 0, 2, 3),
    data: dummyBc,
  });
  svtBank.prepareFrame();
  const ptWritesMat4k = writeTexCalls
    .filter((c) => c.label.startsWith('svt.pageTable') && c.z === 0)
    .map((c) => c.mipLevel)
    .sort((a, b) => a - b);
  const ptWritesMat8k = writeTexCalls
    .filter((c) => c.label.startsWith('svt.pageTable') && c.z === 1)
    .map((c) => c.mipLevel);
  assert.deepEqual(ptWritesMat4k, [1, 2, 3], 'OPT-H4: 4K mip=3 upload must write mips [1,2,3] only');
  assert.deepEqual(ptWritesMat8k, [0], 'OPT-H4: 8K mip=0 upload must write mip [0] only');
  svtBank.settle(true);

  // Next frame expires FRESH bit: 8K mat must write ONLY mip 0.
  writeTexCalls.length = 0;
  svtBank.prepareFrame();
  assert.deepEqual(
    writeTexCalls.filter((c) => c.label.startsWith('svt.pageTable') && c.z === 1).map((c) => c.mipLevel),
    [0],
    'OPT-H4: 8K mip=0 FRESH expiry must write mip [0] only'
  );
  svtBank.settle(true);

  // OPT-M2: active-trimmed feedback readback & high-water clear on unregister.
  copyBufSizes.length = 0;
  clearBufSizes.length = 0;
  svtInternals._frameCounter = 7; // prepareFrame() increments to 8 -> hits READBACK_INTERVAL_FRAMES
  svtBank.prepareFrame();
  svtBank.encodeFeedbackReadback(wrappedDevice.createCommandEncoder());
  svtBank.settle(false);
  assert.equal(copyBufSizes[0], 2 * SVT_FB_STRIDE * 4, 'OPT-M2: copy must trim to 2 active materials');
  assert.equal(clearBufSizes[0], 2 * SVT_FB_STRIDE * 4, 'OPT-M2: clear must trim to 2 active materials');

  svtBank.unregisterMaterial(1);
  copyBufSizes.length = 0;
  clearBufSizes.length = 0;
  svtInternals._frameCounter = 7;
  svtBank.prepareFrame();
  svtBank.encodeFeedbackReadback(wrappedDevice.createCommandEncoder());
  svtBank.settle(false);
  assert.equal(
    copyBufSizes[0],
    1 * SVT_FB_STRIDE * 4,
    'OPT-M2: copy shrinks immediately to 1 active material'
  );
  assert.equal(
    clearBufSizes[0],
    2 * SVT_FB_STRIDE * 4,
    'OPT-M2: first clear after shrink flushes released high-water slot'
  );

  copyBufSizes.length = 0;
  clearBufSizes.length = 0;
  svtInternals._frameCounter = 7;
  svtBank.prepareFrame();
  svtBank.encodeFeedbackReadback(wrappedDevice.createCommandEncoder());
  svtBank.settle(false);
  assert.equal(copyBufSizes[0], 1 * SVT_FB_STRIDE * 4);
  assert.equal(
    clearBufSizes[0],
    1 * SVT_FB_STRIDE * 4,
    'OPT-M2: steady-state clear stays trimmed to 1 material'
  );
  svtBank.destroy();

  // --- B. NaniteSvtBank ---
  const naniteSvt = await NaniteSvtBank.create(backend, mockResources, 'bc7-bc5', undefined, 256);
  naniteSvt.registerMaterial({
    slot: 0,
    name: 'n4k',
    sourceFormat: 'bc7-bc5',
    virtualDimension: 4096,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.8,
    metallicFactor: 0,
    doubleSided: false,
    uvScaleOffset: [1, 1, 0, 0],
    tileUrlTemplate: 'https://example.test/n4k_{mip}_{x}_{y}.bin',
    cacheBinding: undefined,
  });
  naniteSvt.registerMaterial({
    slot: 1,
    name: 'n8k',
    sourceFormat: 'bc7-bc5',
    virtualDimension: 8192,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.8,
    metallicFactor: 0,
    doubleSided: false,
    uvScaleOffset: [1, 1, 0, 0],
    tileUrlTemplate: 'https://example.test/n8k_{mip}_{x}_{y}.bin',
    cacheBinding: undefined,
  });
  naniteSvt.flushUniforms();

  // OPT-H3: idle pumpPhysicalUploads writes 0 B; steady-state encodeFeedbackPass updates ONLY the 32-byte header.
  const naniteInternals = naniteSvt as unknown as {
    _uniformBuffer: GPUBuffer;
    _frameCounter: number;
    _feedbackPipeline: unknown;
    _feedbackGroup0Layout: unknown;
    _feedbackGroup1Layout: unknown;
    _feedbackGroup3Layout: unknown;
    _feedbackGroup2: unknown;
    _feedbackGroup3: unknown;
    _feedbackGroup0: unknown;
    _feedbackGroup1s: unknown[];
    _ensureFeedbackBindGroups: (inputs: unknown) => void;
    _pendingUploads: {
      kind: 'bc';
      svtIdx: number;
      mip: number;
      tx: number;
      ty: number;
      key: number;
      data: Uint8Array;
    }[];
  };
  naniteInternals._feedbackPipeline = { pipeline: {} };
  naniteInternals._feedbackGroup0Layout = {};
  naniteInternals._feedbackGroup1Layout = {};
  naniteInternals._feedbackGroup3Layout = {};
  naniteInternals._feedbackGroup2 = {};
  naniteInternals._feedbackGroup3 = {};
  naniteInternals._feedbackGroup0 = {};
  naniteInternals._feedbackGroup1s = [{}];
  naniteInternals._ensureFeedbackBindGroups = () => {};
  const fakeFbInputs = {
    activeBatchCount: 1,
    bankBuffers: [{}],
    width: 64,
    height: 64,
    visResolveUniformStride: 256,
  } as unknown as Parameters<NaniteSvtBank['encodeFeedbackPass']>[1];

  writeBufCalls.length = 0;
  naniteSvt.pumpPhysicalUploads(1000);
  assert.equal(
    writeBufCalls.filter((c) => c.buf === naniteInternals._uniformBuffer).length,
    0,
    'OPT-H3: idle NaniteSvtBank.pumpPhysicalUploads writes 0 bytes'
  );
  naniteSvt.encodeFeedbackPass(wrappedDevice.createCommandEncoder(), fakeFbInputs);
  naniteSvt.settle(true);
  const naniteUniformWrites = writeBufCalls.filter((c) => c.buf === naniteInternals._uniformBuffer);
  assert.equal(naniteUniformWrites.length, 1);
  assert.equal(naniteUniformWrites[0]!.offset, 0);
  assert.equal(
    naniteUniformWrites[0]!.byteLength,
    32,
    'OPT-H3: NaniteSvtBank steady-state frame write must be 32 B'
  );

  // OPT-H4: 4K skips mip 0 & 5; 8K mip=0 writes mip 0 only.
  writeTexCalls.length = 0;
  naniteInternals._pendingUploads.push({
    kind: 'bc',
    svtIdx: 0,
    mip: 2,
    tx: 0,
    ty: 0,
    key: packSvtTileKey(0, 2, 0, 0),
    data: dummyBc,
  });
  naniteInternals._pendingUploads.push({
    kind: 'bc',
    svtIdx: 1,
    mip: 0,
    tx: 4,
    ty: 5,
    key: packSvtTileKey(1, 0, 4, 5),
    data: dummyBc,
  });
  naniteSvt.pumpPhysicalUploads(1100);
  assert.deepEqual(
    writeTexCalls
      .filter((c) => c.label.startsWith('nanite svt page table') && c.z === 0)
      .map((c) => c.mipLevel)
      .sort((a, b) => a - b),
    [1, 2],
    'OPT-H4: Nanite 4K mip=2 upload must write mips [1,2] only'
  );
  assert.deepEqual(
    writeTexCalls
      .filter((c) => c.label.startsWith('nanite svt page table') && c.z === 1)
      .map((c) => c.mipLevel),
    [0],
    'OPT-H4: Nanite 8K mip=0 upload must write mip [0] only'
  );

  // OPT-M2: active-trimmed feedback readback & high-water clear via encodeFeedbackPass.
  copyBufSizes.length = 0;
  clearBufSizes.length = 0;
  naniteInternals._frameCounter = 7;
  naniteSvt.encodeFeedbackPass(wrappedDevice.createCommandEncoder(), fakeFbInputs);
  naniteSvt.settle(false);
  assert.equal(copyBufSizes[0], 2 * SVT_FB_STRIDE * 4);
  assert.equal(clearBufSizes[0], 2 * SVT_FB_STRIDE * 4);

  naniteSvt.unregisterMaterial(1);
  copyBufSizes.length = 0;
  clearBufSizes.length = 0;
  naniteInternals._frameCounter = 7;
  naniteSvt.encodeFeedbackPass(wrappedDevice.createCommandEncoder(), fakeFbInputs);
  naniteSvt.settle(false);
  assert.equal(copyBufSizes[0], 1 * SVT_FB_STRIDE * 4);
  assert.equal(clearBufSizes[0], 2 * SVT_FB_STRIDE * 4);

  copyBufSizes.length = 0;
  clearBufSizes.length = 0;
  naniteInternals._frameCounter = 7;
  naniteSvt.encodeFeedbackPass(wrappedDevice.createCommandEncoder(), fakeFbInputs);
  naniteSvt.settle(false);
  assert.equal(copyBufSizes[0], 1 * SVT_FB_STRIDE * 4);
  assert.equal(clearBufSizes[0], 1 * SVT_FB_STRIDE * 4);
  naniteSvt.destroy();
});

test('SvtTextureBank aligns gpuBytes accounting, CPU-downsamples single-level 256px RGBA8 tail in 128px mode, and ModelLoaderCoordinator clears LRU mesh cache on invalidation/destroy (P2-1 & P2-3)', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
  });
  t.after(fixture.close);

  const writtenTailMips: { mipLevel: number; width: number; height: number }[] = [];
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
            _data: ArrayBufferView,
            _layout: unknown,
            size: { readonly width: number; readonly height: number }
          ) => {
            if (dst.texture?.label?.includes('tail')) {
              writtenTailMips.push({
                mipLevel: dst.mipLevel ?? 0,
                width: size.width,
                height: size.height,
              });
            }
          },
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const backend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return wrappedDevice;
      }
      if (prop === 'createTextureResource') {
        return (desc: GPUTextureDescriptor) => wrappedDevice.createTexture(desc);
      }
      if (prop === 'releaseTextureResource') {
        return (tex: GPUTexture) => tex.destroy();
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
      return { id: 1, promise: Promise.resolve(new ArrayBuffer(0)), cancel() {}, setPriority() {} };
    },
  } as unknown as ResourceClient;

  // 1. SvtTextureBank gpuBytes includes pageTable + feedback/readback when active, and drops to 0 when empty.
  const svtBank = await SvtTextureBank.create(backend, mockResources, 'rgba8', 128);
  assert.equal(svtBank.gpuBytes, 0, 'Empty standby SvtTextureBank reports 0 gpuBytes');
  svtBank.registerMaterial({
    slot: 0,
    name: 'mat_128',
    tileCodec: 'image',
    virtualDimension: 4096,
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 0.8,
    metallicFactor: 0,
    doubleSided: false,
  });
  const diag = svtBank.inspectDiagnostics();
  assert.ok(
    svtBank.gpuBytes > diag.poolBytes + diag.tailBytes + 1_300_000,
    'Active SvtTextureBank.gpuBytes must include pageTable + feedback/readback buffers (~1.36 MiB)'
  );
  assert.equal(diag.totalGpuBytes, svtBank.gpuBytes);

  // 2. Single-level 256x256 RGBA8 payload in tailDimension=128 mode CPU-downsamples cleanly to 128..4.
  const internals = svtBank as unknown as {
    _tailAlbedoTex: GPUTexture;
    _uploadDecodedTailChannel(
      payload: {
        format: 'rgba8unorm-srgb';
        levels: readonly {
          width: number;
          height: number;
          bytesPerRow: number;
          rowsPerImage: number;
          data: Uint8Array;
        }[];
      },
      dstTex: GPUTexture,
      layer: number
    ): void;
  };
  writtenTailMips.length = 0;
  internals._uploadDecodedTailChannel(
    {
      format: 'rgba8unorm-srgb',
      levels: [
        {
          width: 256,
          height: 256,
          bytesPerRow: 256 * 4,
          rowsPerImage: 256,
          data: new Uint8Array(256 * 256 * 4).fill(200),
        },
      ],
    },
    internals._tailAlbedoTex,
    0
  );
  assert.ok(
    writtenTailMips.length >= 6,
    'Single-level 256px RGBA8 tail must downsample & upload mip chain 128..4'
  );
  assert.deepEqual(writtenTailMips[0], { mipLevel: 0, width: 128, height: 128 });

  svtBank.unregisterMaterial(0);
  assert.equal(svtBank.gpuBytes, 0, 'Releasing all materials reclaims reported gpuBytes back to 0');
  svtBank.destroy();

  // 3. ModelLoaderCoordinator clears matching cacheId on cache.invalidated and clears all on destroy().
  let listener: ((id?: string) => void) | undefined;
  let unsubscribed = false;
  const mockHost = {
    cache: {
      invalidated: {
        addEventListener(fn: (id?: string) => void) {
          listener = fn;
          return () => {
            unsubscribed = true;
          };
        },
      },
    },
  } as unknown as ModelLoaderHost;
  const coord = new ModelLoaderCoordinator(mockHost);
  const meshCache = (
    coord as unknown as { _nanitePbrMeshCache: Map<string, { cacheId: string | undefined; model: unknown }> }
  )._nanitePbrMeshCache;
  meshCache.set('cacheA::https://example.test/a.glb', { cacheId: 'cacheA', model: {} });
  meshCache.set('cacheB::https://example.test/b.glb', { cacheId: 'cacheB', model: {} });
  listener?.('cacheA');
  assert.equal(meshCache.size, 1, 'Invalidating cacheA must evict only cacheA mesh entries');
  assert.equal(meshCache.has('cacheB::https://example.test/b.glb'), true);
  coord.destroy();
  assert.equal(meshCache.size, 0, 'destroy() must clear _nanitePbrMeshCache');
  assert.equal(unsubscribed, true, 'destroy() must unsubscribe cache invalidation listener');
});

function encodeSyntheticMzcpPage(
  clusters: readonly {
    readonly words: Uint32Array;
    readonly vertexCount: number;
    readonly triangleCount: number;
    readonly aabbMin: readonly [number, number, number];
    readonly aabbMax: readonly [number, number, number];
  }[]
): ArrayBuffer {
  const tableBytes = 16 + clusters.length * 40;
  let totalPayloadWords = 0;
  for (const c of clusters) {
    totalPayloadWords += c.words.length;
  }
  const buf = new ArrayBuffer(tableBytes + totalPayloadWords * 4);
  const view = new DataView(buf);
  const payload = new Uint32Array(buf, tableBytes, totalPayloadWords);
  view.setUint32(0, MZCP_MAGIC, true);
  view.setUint32(4, MZCP_VERSION, true);
  view.setUint32(8, clusters.length, true);
  view.setUint32(12, 0, true);
  let wordCursor = 0;
  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i]!;
    const base = 16 + i * 40;
    view.setUint32(base, wordCursor, true);
    view.setUint32(base + 4, c.words.length, true);
    view.setUint32(base + 8, c.vertexCount, true);
    view.setUint32(base + 12, c.triangleCount, true);
    view.setFloat32(base + 16, c.aabbMin[0], true);
    view.setFloat32(base + 20, c.aabbMin[1], true);
    view.setFloat32(base + 24, c.aabbMin[2], true);
    view.setFloat32(base + 28, c.aabbMax[0], true);
    view.setFloat32(base + 32, c.aabbMax[1], true);
    view.setFloat32(base + 36, c.aabbMax[2], true);
    payload.set(c.words, wordCursor);
    wordCursor += c.words.length;
  }
  return buf;
}

test('MZNP v1 manifest, MZCP v1 compact page decoder, and offline-packed PBR bundles satisfy NativeLodDirectory invariants', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const desc = readNanitePbrDescriptor({
    textureManifestUrl: '/assets/fort8k/pbr_manifest.json',
    geometryStreamUrl: '/assets/mznp/fort8k/fort8k.mznp.json',
    svtEnabled: true,
  });
  assert.equal(desc.geometryStreamUrl, '/assets/mznp/fort8k/fort8k.mznp.json');

  const packed = packCompactTexturedCluster({
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    indices: new Uint16Array([0, 1, 2]),
    normBits: 10,
  });
  const encoded = encodeSyntheticMzcpPage([packed]);
  const decoded = decodeCompactPageMzcp(encoded, { cullMode: 2, blend: false, expectedClusterCount: 1 });
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0]!.vertexCount, 3);
  assert.equal(decoded[0]!.triangleCount, 1);
  assert.equal(decoded[0]!.cullMode, 2);
  assert.equal(decoded[0]!.blend, false);
  assert.deepEqual(Array.from(decoded[0]!.words), Array.from(packed.words));

  // Corrupt magic and truncated payload must fail cleanly.
  const badMagic = encoded.slice(0);
  new DataView(badMagic).setUint32(0, 0xdeadbeef, true);
  assert.throws(() => decodeCompactPageMzcp(badMagic), TypeError);
  assert.throws(() => decodeCompactPageMzcp(encoded.slice(0, 20)), RangeError);

  // If offline-packed MZNP bundles are present in .tmp/.build/mznp, validate every primitive end-to-end!
  const mznpRoot = path.resolve(process.cwd(), '.tmp', '.build', 'mznp');
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: 8 });
  try {
    for (const name of ['fort8k', 'fort8k_hi', 'building', 'camera01']) {
      const manifestPath = path.join(mznpRoot, name, `${name}.mznp.json`);
      if (!fs.existsSync(manifestPath)) {
        continue;
      }
      const rawJson: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const manifest = readNanitePbrStreamManifest(
        rawJson,
        `https://example.test/mznp/${name}/${name}.mznp.json`
      );
      assert.ok(manifest.primitives.length >= 1, `${name} must contain at least 1 primitive`);
      const pagesPath = path.join(mznpRoot, name, `${name}.pages.bin`);
      const pagesBuf = fs.readFileSync(pagesPath);
      assert.equal(pagesBuf.byteLength, manifest.pagesByteLength);

      for (const prim of manifest.primitives) {
        const res = scene.registerResource(prim.directory);
        assert.equal(
          scene.hasStopDescent,
          false,
          `${name}/${prim.key} must satisfy strict BVH monotonicity (hasStopDescent === false)`
        );
        scene.unregisterResource(res);
        // Verify Page 0 (coarse root) and Page 1 (first streaming detail page, if present) decode cleanly.
        for (const pageIdx of prim.pageSpans.length > 1 ? [0, 1] : [0]) {
          const span = prim.pageSpans[pageIdx]!;
          const slice = pagesBuf.buffer.slice(
            pagesBuf.byteOffset + span.byteOffset,
            pagesBuf.byteOffset + span.byteOffset + span.byteLength
          );
          const clusters = decodeCompactPageMzcp(slice, { expectedClusterCount: span.clusterCount });
          assert.equal(clusters.length, span.clusterCount);
        }
      }
    }
  } finally {
    scene.destroy();
  }
});

test('NanitePbrPageStreamer streams MZCP detail pages by GPU priority, unpins after render epoch, and restores parent fallback on eviction', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const pool = await NanitePagePool.create(fixture.backend, { maxBytes: 4 * 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: pool.geometry.maxBanks });

  // Build a minimal valid 2-page NativeLodDirectory v2 (Page 0 root parent -> Page 1 finer child).
  const rootCluster = packCompactTexturedCluster({
    positions: new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    indices: new Uint16Array([0, 1, 2]),
    normBits: 10,
  });
  const detailCluster = packCompactTexturedCluster({
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 0.5, 0, 0, 0.5, 0.5, 0.5]),
    indices: new Uint16Array([0, 1, 2, 1, 3, 2]),
    normBits: 10,
  });
  const page0Bin = encodeSyntheticMzcpPage([rootCluster]);
  const page1Bin = encodeSyntheticMzcpPage([detailCluster]);
  const page1Offset = (page0Bin.byteLength + 15) & ~15;
  const combinedPages = new Uint8Array(page1Offset + page1Bin.byteLength);
  combinedPages.set(new Uint8Array(page0Bin), 0);
  combinedPages.set(new Uint8Array(page1Bin), page1Offset);

  // Build 1-node hierarchy with 2 leaf children (child 0 = Page 0 root, child 1 = Page 1 detail).
  const hierarchy = new Uint32Array(60);
  const hf = new Float32Array(hierarchy.buffer);
  // Child 0 (Page 0 root, maxParentErr = inf 0x7c00)
  hf[0] = 100;
  hf[1] = 100;
  hf[2] = 0;
  hf[3] = 200;
  hf[16] = 100;
  hf[17] = 100;
  hf[18] = 0;
  hierarchy[19] = 0x00007c00;
  hf[32] = 100;
  hf[33] = 100;
  hf[34] = 10;
  hierarchy[48] = 0;
  hierarchy[49] = (1 << 16) | 0xffff;
  // Child 1 (Page 1 detail, maxParentErr = 50cm -> half 0x5240)
  const errHalf = 0x5240;
  hf[4] = 100;
  hf[5] = 100;
  hf[6] = 0;
  hf[7] = 200;
  hf[20] = 100;
  hf[21] = 100;
  hf[22] = 0;
  hierarchy[23] = errHalf;
  hf[36] = 100;
  hf[37] = 100;
  hf[38] = 10;
  hierarchy[51] = 0;
  hierarchy[52] = (1 << 16) | 0xffff;

  const clusterLod = new Uint32Array(10);
  const clf = new Float32Array(clusterLod.buffer);
  // Cluster 0 (Page 0 root): lodSphere + lodError = errHalf
  clf[0] = 100;
  clf[1] = 100;
  clf[2] = 0;
  clf[3] = 200;
  clusterLod[4] = errHalf;
  // Cluster 1 (Page 1 detail): lodSphere + lodError = 0
  clf[5] = 100;
  clf[6] = 100;
  clf[7] = 0;
  clf[8] = 200;
  clusterLod[9] = 0;

  const dirJson = {
    format: 'native-lod-directory-v2',
    engineCommit: '726c6b8ecaf688541ecab4dac2c4829a86afec84',
    resource: 'mesh0',
    hierarchy: Array.from(hierarchy),
    roots: [0],
    rootReferences: [0, 0, 0, 0],
    pageRanges: [0, 1, 2],
    pages: [
      {
        byteLength: page0Bin.byteLength,
        dependencies: [],
        vertexBase: 0,
        indexBase: 0,
        vertexCount: 3,
        triangleCount: 1,
        clusters: [{ vertices: 3, triangles: 1, flags: 2, vertexBase: 0, indexBase: 0 }],
      },
      {
        byteLength: page1Bin.byteLength,
        dependencies: [],
        vertexBase: 3,
        indexBase: 3,
        vertexCount: 4,
        triangleCount: 2,
        clusters: [{ vertices: 4, triangles: 2, flags: 2, vertexBase: 3, indexBase: 3 }],
      },
    ],
    groups: [
      {
        pages: [0],
        parts: [{ page: 0, firstCluster: 0, numClusters: 1, leafCounter: 1, locations: [0] }],
        parents: [],
      },
      {
        pages: [1],
        parts: [{ page: 1, firstCluster: 0, numClusters: 1, leafCounter: 0, locations: [1] }],
        parents: [{ group: 0, part: 0, clusters: [0] }],
      },
    ],
    vertexCount: 7,
    indexCount: 9,
    clusterLod: Array.from(clusterLod),
  };

  const manifest = readNanitePbrStreamManifest(
    {
      format: 'mznp-v1',
      pagesUri: 'test.pages.bin',
      pagesByteLength: combinedPages.byteLength,
      localSphere: [1, 1, 0, 2],
      materials: [
        {
          index: 0,
          name: 'mat0',
          baseColorFactor: [1, 1, 1, 1],
          roughnessFactor: 0.8,
          metallicFactor: 0,
          doubleSided: false,
          translucent: false,
        },
      ],
      primitives: [
        {
          key: 'mesh0',
          materialIndex: 0,
          worldMatrix: Array.from(Matrix4.IDENTITY),
          localSphere: [1, 1, 0, 2],
          localAabbMin: [0, 0, 0],
          localAabbMax: [2, 2, 0],
          texelFactor: 2,
          spatialBounds: [],
          directory: dirJson,
          pageSpans: [
            {
              pageIndex: 0,
              byteOffset: 0,
              byteLength: page0Bin.byteLength,
              clusterCount: 1,
              vertexCount: 3,
              triangleCount: 1,
              lodMin: 1,
              lodMax: 1,
            },
            {
              pageIndex: 1,
              byteOffset: page1Offset,
              byteLength: page1Bin.byteLength,
              clusterCount: 1,
              vertexCount: 4,
              triangleCount: 2,
              lodMin: 0,
              lodMax: 0,
            },
          ],
          stats: {
            levelCount: 2,
            sourceTriangles: 2,
            rootTriangles: 1,
            totalDagTriangles: 3,
            totalClusters: 2,
            totalGroups: 2,
            pageCount: 2,
            rootPageBytes: page0Bin.byteLength,
            totalPageBytes: page0Bin.byteLength + page1Bin.byteLength,
          },
        },
      ],
    },
    'https://example.test/mznp/test.mznp.json'
  );

  const rangeRequests: string[] = [];
  const mockResources = {
    fetch(req: { readonly url: string; readonly headers?: Record<string, string> }) {
      const range = req.headers?.Range ?? '';
      rangeRequests.push(range);
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(m, `Expected HTTP Range header, got "${range}"`);
      const start = Number(m[1]);
      const end = Number(m[2]);
      const slice = combinedPages.buffer.slice(start, end + 1);
      return {
        id: 1,
        promise: Promise.resolve(slice),
        cancel() {},
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  let reselectBumps = 0;
  let frameSerial = 5;
  const streamer = new NanitePbrPageStreamer({
    resources: mockResources,
    pool,
    scene,
    isClosed: () => false,
    nextSubmissionSerial: () => frameSerial,
    recordPickSlots: () => {},
    clearPickSlots: () => {},
    markReselectAndFeedback: () => {
      reselectBumps++;
    },
  });

  const prim = manifest.primitives[0]!;
  const rootKey = streamer.allocatePageKey();
  const rootHandle = pool.installCompactPage(streamer.pageOwner, rootKey, decodeCompactPageMzcp(page0Bin))!;
  const res = scene.registerResource(prim.directory);
  scene.setPageResidency(res, 0, rootHandle.clusterSlots);
  const inst = scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY });

  const unregister = streamer.registerPrimitive({
    modelId: 42,
    instanceId: inst.instanceId,
    resource: res,
    pagesUrl: manifest.pagesUrl,
    pageSpans: prim.pageSpans,
    rootPageKey: rootKey,
    rootHandle,
    cullMode: 0,
    blend: false,
    sourceTriangles: prim.stats.sourceTriangles,
    rootTriangles: prim.stats.rootTriangles,
    levelCount: prim.stats.levelCount,
  });

  // Initial state: ONLY Page 0 is resident & pinned.
  assert.equal(streamer.diagnostics.residentPages, 1);
  assert.equal(streamer.diagnostics.totalPages, 2);
  assert.equal(rootHandle.pinCount, 1);

  // GPU feedback requests Page 1 -> triggers HTTP Range fetch & installs Page 1 with initial pin.
  assert.equal(streamer.recordPageDemand(inst.instanceId, 1, true, false, 9000), true);
  streamer.applyFeedback(frameSerial);
  // Wait for async Range fetch + install microtasks.
  await new Promise<void>((resolve) => setTimeout(resolve, 20));

  assert.equal(rangeRequests.length, 1);
  assert.equal(rangeRequests[0], `bytes=${page1Offset}-${page1Offset + page1Bin.byteLength - 1}`);
  assert.equal(streamer.diagnostics.residentPages, 2);
  assert.equal(streamer.diagnostics.pageLoads, 1);
  assert.ok(reselectBumps >= 1);

  // After feedback epoch advances past installedSerial, Page 1 unpins into LRU while Page 0 stays pinned.
  pool.advanceEpoch();
  streamer.applyFeedback(frameSerial + 1);
  assert.equal(rootHandle.pinCount, 1, 'Page 0 root must remain permanently pinned');
  assert.equal(pool.hasEvictableColdPages(), false, 'Recently touched/unpinned page waits for coldEpochAge');

  // Advance epochs without touching Page 1 -> simulate pool LRU eviction!
  pool.advanceEpoch();
  pool.advanceEpoch();
  pool.advanceEpoch();
  assert.equal(pool.hasEvictableColdPages(), true, 'Cold unpinned Page 1 must become LRU-evictable');

  // Directly trigger eviction callback as NanitePagePool does under memory pressure.
  const entryInternals = (
    streamer as unknown as {
      _entriesByInstance: Map<
        number,
        { pages: ({ pageKey: number; handle: typeof rootHandle } | undefined)[] }
      >;
    }
  )._entriesByInstance.get(inst.instanceId)!;
  const page1Handle = entryInternals.pages[1]!.handle;
  const page1Key = entryInternals.pages[1]!.pageKey;
  pool.releasePage(page1Handle);
  streamer.pageOwner.onPageEvicted(page1Key);

  assert.equal(streamer.diagnostics.residentPages, 1, 'Eviction must roll residentPages back to Page 0');
  assert.equal(streamer.diagnostics.pageEvictions, 1);

  // Verify DAG LOD level derivation, pause gating, forced detail-page eviction, and per-page debug diagnostics.
  const lodLevels = computeDirectoryClusterLodLevels(prim.directory);
  assert.equal(lodLevels[0]![0], 1, 'Page 0 parent cluster must derive LOD level 1');
  assert.equal(lodLevels[1]![0], 0, 'Page 1 leaf cluster must derive LOD level 0');

  streamer.setPaused(true);
  assert.equal(streamer.paused, true);
  const reqsBeforePause = rangeRequests.length;
  streamer.recordPageDemand(inst.instanceId, 1, true, false, 9500);
  streamer.applyFeedback(frameSerial + 2);
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
  assert.equal(rangeRequests.length, reqsBeforePause, 'Paused streamer must not dispatch new Range fetches');

  const dbgSnap = streamer.inspectDiagnostics('lod', true);
  assert.equal(dbgSnap.visMode, 'lod');
  assert.equal(dbgSnap.wireframe, true);
  assert.equal(dbgSnap.streamPaused, true);
  assert.equal(dbgSnap.primitives.length, 1);
  assert.equal(dbgSnap.primitives[0]!.pageStates[0], '4');
  assert.ok(dbgSnap.recentTransfers.length >= 1 && dbgSnap.recentTransfers[0]!.pageIndex === 1);

  // Unregister & teardown must leave zero resident pages in NanitePagePool.
  unregister();
  assert.equal(streamer.diagnostics.streamingPrimitives, 0);
  assert.equal(pool.diagnostics.residentPages, 0);
  scene.removeInstance(inst);
  scene.unregisterResource(res);
  streamer.destroy();
  scene.destroy();
  pool.destroy();
});
