import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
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
import { NaniteHlodController } from '../../../src/render/features/virtualGeometry/unified/NaniteHlodController.js';
import { NaniteInstanceExplodePass } from '../../../src/render/features/virtualGeometry/unified/NaniteInstanceExplodePass.js';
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
  MZN_MAX_GPU_CHUNKS_PER_PAGE,
  MZN_PACK_INLINE_ROOT,
  MZRT_COMPACT_FLAG_COMPONENT_IDS,
  MZRT_COMPACT_FLAG_F64_TRANSLATIONS,
  MZRT_COMPACT_FLAG_MATERIAL_OVERRIDES,
  MZRT_COMPACT_FLAG_U32_FLAGS,
  MZRT_FLAG_BODY_ZSTD,
  MZRT_FLAG_COMPACT_INSTANCES,
  MZRT_HEADER_BYTES,
  MZRT_MAGIC,
  MZRT_TEXEL_FLAG_HAS_MESH_INDEX,
  MZRT_VERSION,
  crc32Ieee,
  parseMznRootBin,
  readMznManifest,
} from '../../../src/shared/nanite/MznFormat.js';
import { MzftReader } from '../../../src/resource/loaders/nanite/MzftReader.js';
import { compileEngineeringTinToMzn } from '../../../src/shared/terrain/buildEngineeringTinMzn.js';
import { NaniteFeatureStylePool } from '../../../src/render/features/virtualGeometry/unified/NaniteFeatureStylePool.js';
import { NaniteStyleController } from '../../../src/render/features/virtualGeometry/unified/NaniteStyleController.js';
import {
  decodeAndPrepackMzpgPage,
  decodeMzpgToRawClusters,
} from '../../../src/resource/loaders/nanite/mzn/decodeMzpg.js';
import {
  MznAssetStore,
  expandMzrtRootBuffer,
} from '../../../src/resource/loaders/nanite/mzn/MznAssetStore.js';
import { NativePageStore } from '../../../src/resource/loaders/nanite/NativePageStore.js';
import { buildRefitResourceTopology } from '../../../src/render/features/virtualGeometry/unified/NaniteNodeBoundsRefitPass.js';
import { MznPageStreamer } from '../../../src/render/features/virtualGeometry/unified/streaming/MznPageStreamer.js';
import type { MznFetchPagesResult, MznOpenAssetResult } from '../../../src/shared/nanite/MznProtocol.js';
import { readModelOptions } from '../../../src/shared/protocol/ModelProtocol.js';
import { readNativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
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
import { SvtPoolBankBase } from '../../../src/render/gpu/textures/svt/SvtPoolBankBase.js';
import { SvtTextureBank } from '../../../src/render/gpu/textures/svt/SvtTextureBank.js';
import { NaniteSvtBank } from '../../../src/render/features/virtualGeometry/unified/textures/svt/NaniteSvtBank.js';
import { NtcTextureBank } from '../../../src/render/gpu/textures/NtcTextureBank.js';
import { SVT_FB_STRIDE, packSvtTileKey } from '../../../src/shared/textures/SvtTypes.js';
import selectionOutlineNaniteMaskCode from '../../../src/render/features/postProcess/shaders/selectionOutlineNaniteMask.wgsl';
import visRasterMaskedCode from '../../../src/render/features/virtualGeometry/unified/shaders/naniteVisRasterMasked.wgsl';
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

  const res = scene.registerMznResource(built.directory);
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
  const res = scene.registerMznResource(built.directory);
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
    standbyMiB > 6.1 && standbyMiB < 6.7,
    `Expected ~6.38 MiB 256px tail + pageTable + feedback/readback/uniform standby, got ${standbyMiB.toFixed(2)}`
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
  assert.ok(
    tier1MiB > 19.5 && tier1MiB < 20.4,
    `Expected ~19.93 MiB at Tier 1 including feedback/readback/uniforms, got ${tier1MiB.toFixed(2)}`
  );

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
  assert.equal(svt.gpuBytes / (1024 * 1024) < 6.7, true);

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
    denseStandbyMiB > 2.4 && denseStandbyMiB < 2.9,
    `Expected ~2.63 MiB 128px tail + pageTable + feedback/readback/uniform standby, got ${denseStandbyMiB.toFixed(2)}`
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

test('MZN v1 manifest, root.bin (MZRT/MZDR), MZPG v1 Zstd+Meshopt decoder, 4-UV ChunkBank packing, and all offline bundles pass strict invariants', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  assert.equal(crc32Ieee(new TextEncoder().encode('123456789')), 0xcbf43926);

  const desc = readNanitePbrDescriptor({
    textureManifestUrl: '/assets/fort8k/pbr_manifest.json',
    geometryStreamUrl: '/assets/mzn/fort8k/fort8k.mzn.json',
    coalesceTargetBytes: 131072,
    svtEnabled: true,
  });
  assert.equal(desc.geometryStreamUrl, '/assets/mzn/fort8k/fort8k.mzn.json');
  assert.equal(desc.coalesceTargetBytes, 131072);

  const mznRoot = path.resolve(process.cwd(), '.tmp', '.build', 'mzn');
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: 8 });
  const bundles = [
    { dir: 'fort8k', stem: 'fort8k', expectUvSets: 2, expectPackMode: 'range' },
    { dir: 'fort8k_hi', stem: 'fort8k_hi', expectUvSets: 2, expectPackMode: 'range' },
    { dir: 'building', stem: 'building', expectUvSets: 1, expectPackMode: 'range' },
    { dir: 'camera01', stem: 'camera01', expectUvSets: 1, expectPackMode: 'range' },
    { dir: 'fort8k_128k_discrete', stem: 'fort8k_128k', expectUvSets: 2, expectPackMode: 'discrete' },
    { dir: 'camera01_4uv', stem: 'camera01_4uv', expectUvSets: 4, expectPackMode: 'range' },
  ] as const;

  let validatedBundles = 0;
  try {
    for (const b of bundles) {
      const manifestPath = path.join(mznRoot, b.dir, `${b.stem}.mzn.json`);
      if (!fs.existsSync(manifestPath)) {
        continue;
      }
      validatedBundles++;
      const manifest = readMznManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
      assert.equal(manifest.streaming.packMode, b.expectPackMode);
      assert.equal(manifest.summary.maxUvSets, b.expectUvSets);

      const rootRaw = fs.readFileSync(path.join(mznRoot, b.dir, manifest.root.uri));
      const rootBuf = rootRaw.buffer.slice(rootRaw.byteOffset, rootRaw.byteOffset + rootRaw.byteLength);
      const parsed = parseMznRootBin(rootBuf, true);
      assert.equal(parsed.meshes.length, manifest.summary.meshCount);
      assert.equal(parsed.pageDirectory.length, manifest.summary.totalPages);

      // Corrupt CRC-32 must be rejected cleanly.
      const badRoot = rootBuf.slice(0);
      const badBytes = new Uint8Array(badRoot);
      badBytes[badBytes.byteLength - 1] = (badBytes[badBytes.byteLength - 1]! ^ 0xff) & 0xff;
      assert.throws(() => parseMznRootBin(badRoot, true), RangeError);

      for (let mi = 0; mi < parsed.meshes.length; mi++) {
        const mesh = parsed.meshes[mi]!;
        const dir = parsed.directories[mi]!;
        // Root node must hold +Infinity maxParentLodError (prevents planetary-range root disappearance).
        const rootNode = dir.roots[0]!;
        let hasInfRoot = false;
        for (let ch = 0; ch < 4; ch++) {
          if (dir.nodeFloats[(rootNode * 4 + ch) * 16 + 11] === Infinity) {
            hasInfRoot = true;
          }
        }
        assert.equal(hasInfRoot, true, `${b.stem}/mesh${mi} root must have +Infinity maxParentLodError`);

        const res = scene.registerMznResource(dir);
        assert.equal(
          scene.hasStopDescent,
          false,
          `${b.stem}/mesh${mi} must satisfy strict SI-meter f32 BVH monotonicity`
        );
        scene.unregisterResource(res);

        // Decode Page 0 (inline root) and first detail page (if present) via real Zstd + Meshopt WASM!
        const p0Entry = parsed.pageDirectory[mesh.globalPageStart]!;
        assert.equal(p0Entry.packIndex, MZN_PACK_INLINE_ROOT);
        const p0Slice = new Uint8Array(
          rootBuf,
          parsed.rootPagesOffset + p0Entry.byteOffset,
          p0Entry.compressedBytes
        );
        const p0Prepacked = await decodeAndPrepackMzpgPage(p0Slice, {
          globalPageId: p0Entry.globalPageId,
          meshIndex: mi,
          localPageIndex: 0,
          fromCache: false,
        });
        assert.equal(p0Prepacked.clusterCount, p0Entry.clusterCount);
        assert.ok(p0Prepacked.chunkCount <= MZN_MAX_GPU_CHUNKS_PER_PAGE);
        // Verify ClusterHeader.word[0] bits 25..27 encode exact uvSetCount (0..4) and !F32_POS + RAW_TRIS.
        const hdr0 = p0Prepacked.chunkWords[0]!;
        assert.equal((hdr0 >>> 25) & 7, mesh.uvSetCount);
        assert.equal((hdr0 >>> 17) & 1, 0, 'MZN v1 clusters must use quantized integer grid (!F32_POS)');
        assert.equal((hdr0 >>> 17) & 4, 4, 'MZN v1 clusters must use order-preserving RAW_TRIS');

        if (mesh.localPageCount > 1) {
          const p1Entry = parsed.pageDirectory[mesh.globalPageStart + 1]!;
          const packMeta = manifest.packs[p1Entry.packIndex]!;
          const packRaw = fs.readFileSync(path.join(mznRoot, b.dir, packMeta.uri));
          const p1Slice = new Uint8Array(
            packRaw.buffer,
            packRaw.byteOffset + p1Entry.byteOffset,
            p1Entry.compressedBytes
          );
          const p1Prepacked = await decodeAndPrepackMzpgPage(p1Slice, {
            globalPageId: p1Entry.globalPageId,
            meshIndex: mi,
            localPageIndex: 1,
            fromCache: false,
          });
          assert.equal(p1Prepacked.clusterCount, p1Entry.clusterCount);
          assert.ok(p1Prepacked.chunkCount <= MZN_MAX_GPU_CHUNKS_PER_PAGE);
          const rawDecoded = await decodeMzpgToRawClusters(p1Slice);
          assert.equal(rawDecoded.clusters.length, p1Entry.clusterCount);
          assert.equal(rawDecoded.uvSetCount, mesh.uvSetCount);
        }
      }
    }
    assert.ok(validatedBundles >= 1, 'Expected offline-packed MZN bundles under .tmp/.build/mzn');
  } finally {
    scene.destroy();
  }
});

test('MznAssetStore + MznPageStreamer perform OPFS/RAM cache-first, HTTP 206 Range coalescing (128K/256K), 200-flood guard, frame-budgeted install, and LRU rollback', async (t) => {
  const mznDir = path.resolve(process.cwd(), '.tmp', '.build', 'mzn', 'fort8k');
  const manifestPath = path.join(mznDir, 'fort8k.mzn.json');
  if (!fs.existsSync(manifestPath)) {
    return;
  }

  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const pool = await NanitePagePool.create(fixture.backend, { maxBytes: 8 * 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: pool.geometry.maxBanks });

  const files = new Map<string, Buffer>();
  for (const fname of fs.readdirSync(mznDir)) {
    files.set(`https://example.test/mzn/fort8k/${fname}`, fs.readFileSync(path.join(mznDir, fname)));
  }

  const rangeLog: string[] = [];
  let forceBroken200 = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const data = files.get(url);
    if (data === undefined) {
      return new Response('not found', { status: 404 });
    }
    const headersObj = init?.headers as Record<string, string> | undefined;
    const range = headersObj?.Range;
    if (range !== undefined) {
      rangeLog.push(range);
      if (forceBroken200) {
        return new Response(new Uint8Array(data), {
          status: 200,
          headers: { 'content-length': String(data.byteLength) },
        });
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(m);
      const start = Number(m[1]);
      const end = Number(m[2]);
      const slice = new Uint8Array(data.subarray(start, end + 1));
      return new Response(slice, {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${data.byteLength}` },
      });
    }
    return new Response(new Uint8Array(data), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const store = new MznAssetStore();
  t.after(() => store.clear());

  const openRes = (await store.execute(
    {
      action: 'openAsset',
      manifestUrl: 'https://example.test/mzn/fort8k/fort8k.mzn.json',
      coalesceTargetBytes: 256 * 1024,
    },
    undefined,
    new AbortController().signal
  )) as MznOpenAssetResult;

  assert.equal(openRes.manifest.format, 'mzn-v1');
  assert.equal(openRes.rootPages.length, openRes.manifest.summary.meshCount);
  const parsedRoot = parseMznRootBin(openRes.rootBuffer, false);

  // Pick a mesh with >= 3 pages to verify adjacent Range coalescing + RAM cache hit + HTTP 200 flood guard.
  const meshIdx = parsedRoot.meshes.findIndex((m) => m.localPageCount >= 3);
  assert.ok(meshIdx >= 0);
  const mesh = parsedRoot.meshes[meshIdx]!;
  const detailGlobalIds = [mesh.globalPageStart + 1, mesh.globalPageStart + 2];

  // Test strict HTTP 200 flood protection (> 512 KiB pack returning 200 must reject!).
  forceBroken200 = true;
  await assert.rejects(
    store.execute(
      { action: 'fetchPages', assetId: openRes.assetId, globalPageIds: [detailGlobalIds[0]!] },
      undefined,
      new AbortController().signal
    ),
    /ignored Range header/
  );
  forceBroken200 = false;
  rangeLog.length = 0;

  // Wire MznPageStreamer backed directly by MznAssetStore via mock ResourceClient.
  const mockResources = {
    mzn(req: Parameters<MznAssetStore['execute']>[0], signal?: AbortSignal) {
      const ac = new AbortController();
      signal?.addEventListener('abort', () => ac.abort(), { once: true });
      return {
        id: 1,
        promise: store.execute(req, undefined, ac.signal),
        cancel() {
          ac.abort();
        },
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  let frameSerial = 5;
  let reselectCount = 0;
  const streamer = new MznPageStreamer({
    resources: mockResources,
    pool,
    scene,
    isClosed: () => false,
    nextSubmissionSerial: () => frameSerial,
    recordPickSlots: () => {},
    clearPickSlots: () => {},
    markReselectAndFeedback: () => {
      reselectCount++;
    },
  });

  const rootPage = openRes.rootPages.find((p) => p.meshIndex === meshIdx)!;
  const rootKey = streamer.allocatePageKey();
  const rootHandle = pool.installPrepackedPage(streamer.pageOwner, rootKey, rootPage)!;
  const res = scene.registerMznResource(parsedRoot.directories[meshIdx]!);
  scene.setPageResidency(res, 0, rootHandle.clusterSlots);
  const inst = scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY });

  const streamHandle = streamer.registerMesh({
    modelId: 77,
    assetId: openRes.assetId,
    instanceId: inst.instanceId,
    meshIndex: meshIdx,
    key: `mesh${meshIdx}`,
    materialName: openRes.manifest.materials[mesh.materialIndex]!.name,
    resource: res,
    pages: parsedRoot.pageDirectory.slice(mesh.globalPageStart, mesh.globalPageStart + mesh.localPageCount),
    rootPageKey: rootKey,
    rootHandle,
    cullMode: 0,
    blend: false,
    coalesceTargetBytes: 256 * 1024,
    sourceTriangles: 10000,
    rootTriangles: rootPage.totalTriangles,
    levelCount: parsedRoot.directories[meshIdx]!.levelCount,
  });

  // Demand pages 1 & 2 -> Resource Worker fetches via HTTP 206 Range and installs cleanly.
  streamer.recordPageDemand(inst.instanceId, 1, true, false, 9000);
  streamer.recordPageDemand(inst.instanceId, 2, true, false, 8500);
  streamer.applyFeedback(frameSerial);
  await new Promise<void>((r) => setTimeout(r, 30));
  streamer.drainPendingInstalls();

  const diagLoaded = streamer.inspectDiagnostics('pages', false);
  assert.equal(diagLoaded.residentPages, 3);
  assert.equal(diagLoaded.pageLoads, 2);
  assert.equal(streamHandle.getResidentDetailPages().length, 2);
  assert.ok(rangeLog.length >= 1);
  assert.ok(reselectCount >= 1);

  // Force eviction -> rolls cleanly back to Page 0; re-demand hits Resource Worker RAM LRU (0 new HTTP!).
  const evicted = streamer.evictAllDetailPages();
  assert.equal(evicted, 2);
  assert.equal(streamer.inspectDiagnostics('pages', false).residentPages, 1);

  const reqsBeforeReStream = rangeLog.length;
  streamer.recordPageDemand(inst.instanceId, 1, true, false, 9500);
  streamer.applyFeedback(frameSerial + 2);
  await new Promise<void>((r) => setTimeout(r, 30));
  streamer.drainPendingInstalls();

  assert.equal(
    rangeLog.length,
    reqsBeforeReStream,
    'Re-streaming evicted page must hit Resource Worker LRU with 0 HTTP'
  );
  const diagCached = streamer.inspectDiagnostics('lod', true);
  assert.equal(diagCached.residentPages, 2);
  assert.equal(diagCached.cachedPageHits, 1);
  assert.equal(diagCached.visMode, 'lod');
  assert.equal(diagCached.wireframe, true);
  assert.equal(diagCached.primitives[0]!.pageStates[0], '4');

  // Direct test of MznAssetStore 128K vs 256K coalescing target parameter.
  const directFetch = (await store.execute(
    {
      action: 'fetchPages',
      assetId: openRes.assetId,
      globalPageIds: [detailGlobalIds[1]!],
      coalesceTargetBytes: 128 * 1024,
    },
    undefined,
    new AbortController().signal
  )) as MznFetchPagesResult;
  assert.equal(directFetch.pages.length, 1);
  assert.equal(directFetch.cacheHitBytes > 0, true);

  streamHandle.unregister();
  assert.equal(pool.diagnostics.residentPages, 0);
  scene.removeInstance(inst);
  scene.unregisterResource(res);
  streamer.destroy();
  scene.destroy();
  pool.destroy();
});

test('MZN v1 BIM: ModelProtocol type:mzn, MznPageStreamer pre-publish gate & shared instances, MZDR refit topology, and NativePageStore fractureMznFeature', async (t) => {
  // 1. ModelProtocol admission for first-class type: 'mzn'.
  const parsedModel = readModelOptions({
    type: 'mzn',
    url: 'https://example.test/bim/china_zun_bottom.mzn.json',
    mzn: { coalesceTargetBytes: 128 * 1024 },
  });
  assert.equal(parsedModel.configuration.type, 'mzn');
  assert.equal(parsedModel.configuration.mzn?.coalesceTargetBytes, 128 * 1024);
  assert.throws(
    () => readModelOptions({ type: 'gltf', url: 'https://example.test/a.glb', mzn: {} }),
    /type mzn/
  );

  // 2. NativeStream fractureMznFeature validator.
  const validatedReq = readNativeStreamRequest({
    action: 'fractureMznFeature',
    assetId: 'mzn_1',
    manifestUrl: 'https://example.test/bim/china_zun_bottom.mzn.json',
    geometry: 3,
    set: 0,
    localId: 12,
    translucent: true,
    options: {
      pattern: 'auto',
      material: 'glass',
      pieceCount: 8,
      impulse: 6,
      angularImpulse: 4,
      gravity: 9.81,
      allowSecondaryFracture: true,
      maxFractureLevel: 2,
    },
  });
  assert.equal(validatedReq.action, 'fractureMznFeature');

  // 3. MznPageStreamer shared-instance demand + beforePublishPage pre-binding gate (0 ghost frames).
  const mznDir = path.resolve(process.cwd(), '.tmp', '.build', 'mzn', 'fort8k');
  const fortManifestPath = path.join(mznDir, 'fort8k.mzn.json');
  if (fs.existsSync(fortManifestPath)) {
    const fixture = await createNativeGeometryBackingFixture({
      managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
      maxBufferSize: 64 * 1024 * 1024,
    });
    t.after(fixture.close);

    const pool = await NanitePagePool.create(fixture.backend, { maxBytes: 8 * 1024 * 1024, initialBanks: 1 });
    const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: pool.geometry.maxBanks });
    const files = new Map<string, Buffer>();
    for (const fname of fs.readdirSync(mznDir)) {
      files.set(`https://example.test/mzn/fort8k/${fname}`, fs.readFileSync(path.join(mznDir, fname)));
    }
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const data = files.get(url);
      if (data === undefined) {
        return new Response('not found', { status: 404 });
      }
      const range = (init?.headers as Record<string, string> | undefined)?.Range;
      if (range !== undefined) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        const start = Number(m[1]);
        const end = Number(m[2]);
        return new Response(new Uint8Array(data.subarray(start, end + 1)), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${data.byteLength}` },
        });
      }
      return new Response(new Uint8Array(data), { status: 200 });
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    const store = new MznAssetStore();
    t.after(() => store.clear());
    const openRes = (await store.execute(
      { action: 'openAsset', manifestUrl: 'https://example.test/mzn/fort8k/fort8k.mzn.json' },
      undefined,
      new AbortController().signal
    )) as MznOpenAssetResult;
    const parsedRoot = parseMznRootBin(openRes.rootBuffer, false);
    const meshIdx = parsedRoot.meshes.findIndex((m) => m.localPageCount >= 2);
    assert.ok(meshIdx >= 0);
    const mesh = parsedRoot.meshes[meshIdx]!;
    const dir = parsedRoot.directories[meshIdx]!;

    // Verify MZDR buildRefitResourceTopology builds leaf jobs, bottom-up internal buckets, and root job.
    const refitTopo = buildRefitResourceTopology({
      resourceSlot: 0,
      dynSlotBase: 16,
      nodeBaseWord: 128,
      leafMetaWords: new Uint32Array([0 | (2 << 20)]),
      firstEdge: 0,
      mznDirectory: dir,
      rootsWordRel: 64,
      rootCount: dir.rootCount,
    });
    assert.ok(refitTopo.leafJobs.length >= 4);
    assert.ok(refitTopo.rootJob !== undefined);
    assert.equal(refitTopo.rootJob![3], dir.rootCount);

    let releaseGate!: (ok: boolean) => void;
    let gateCalls = 0;
    const mockResources = {
      mzn(req: Parameters<MznAssetStore['execute']>[0], signal?: AbortSignal) {
        const ac = new AbortController();
        signal?.addEventListener('abort', () => ac.abort(), { once: true });
        return {
          id: 1,
          promise: store.execute(req, undefined, ac.signal),
          cancel() {
            ac.abort();
          },
          setPriority() {},
        };
      },
    } as unknown as ResourceClient;

    const streamer = new MznPageStreamer({
      resources: mockResources,
      pool,
      scene,
      isClosed: () => false,
      nextSubmissionSerial: () => 10,
      recordPickSlots: () => {},
      clearPickSlots: () => {},
      markReselectAndFeedback: () => {},
    });

    const rootPage = openRes.rootPages.find((p) => p.meshIndex === meshIdx)!;
    const rootKey = streamer.allocatePageKey();
    const rootHandle = pool.installPrepackedPage(streamer.pageOwner, rootKey, rootPage)!;
    const res = scene.registerMznResource(dir);
    scene.setPageResidency(res, 0, rootHandle.clusterSlots);
    const instA = scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY });
    const instB = scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY });

    const sh = streamer.registerMesh({
      modelId: 88,
      assetId: openRes.assetId,
      instanceId: instA.instanceId,
      meshIndex: meshIdx,
      key: `mesh${meshIdx}`,
      materialName: 'shared',
      resource: res,
      pages: parsedRoot.pageDirectory.slice(mesh.globalPageStart, mesh.globalPageStart + mesh.localPageCount),
      rootPageKey: rootKey,
      rootHandle,
      cullMode: 0,
      blend: false,
      coalesceTargetBytes: 256 * 1024,
      sourceTriangles: 5000,
      rootTriangles: rootPage.totalTriangles,
      levelCount: dir.levelCount,
      needsBeforePublish: () => true,
      beforePublishPage: () => {
        gateCalls++;
        return new Promise<boolean>((resolve) => {
          releaseGate = resolve;
        });
      },
    });
    sh.attachInstance(instB.instanceId);

    // Demand via secondary instance instB -> must trigger streaming and pause before setPageResidency!
    streamer.recordPageDemand(instB.instanceId, 1, true, false, 9999);
    streamer.applyFeedback(10);
    await new Promise<void>((r) => setTimeout(r, 30));
    streamer.drainPendingInstalls();

    assert.equal(gateCalls, 1, 'beforePublishPage gate must run for styled/exploded pages');
    assert.equal(
      sh.getResidentDetailPages().length,
      0,
      'Page must NOT be published into scene residency until beforePublishPage resolves'
    );
    releaseGate(true);
    await new Promise<void>((r) => setTimeout(r, 10));
    assert.equal(
      sh.getResidentDetailPages().length,
      1,
      'Page must publish immediately once beforePublishPage resolves true'
    );

    sh.unregister();
    scene.removeInstance(instA);
    scene.removeInstance(instB);
    scene.unregisterResource(res);
    streamer.destroy();
    scene.destroy();
    pool.destroy();
  }

  // 4. Real Rust-packed China Zun BIM MZN v1 + MZFT v3 + MZFB v1 end-to-end read, refit, & fracture test!
  const bimDir = path.resolve(process.cwd(), '.tmp', '.build', 'mzn_bim', 'china_zun', 'bottom');
  const bimManifestPath = path.join(bimDir, 'china_zun_bottom.mzn.json');
  if (fs.existsSync(bimManifestPath)) {
    const bimFiles = new Map<string, Buffer>();
    for (const fname of fs.readdirSync(bimDir)) {
      bimFiles.set(`https://example.test/bim/bottom/${fname}`, fs.readFileSync(path.join(bimDir, fname)));
    }
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const data = bimFiles.get(url);
      if (data === undefined) {
        return new Response('not found', { status: 404 });
      }
      const range = (init?.headers as Record<string, string> | undefined)?.Range;
      if (range !== undefined) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        const start = Number(m[1]);
        const end = Number(m[2]);
        return new Response(new Uint8Array(data.subarray(start, end + 1)), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${data.byteLength}` },
        });
      }
      return new Response(new Uint8Array(data), { status: 200 });
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    const mznStore = new MznAssetStore();
    const nativePages = new NativePageStore({ mznStore });
    t.after(() => {
      nativePages.destroy();
      mznStore.clear();
    });

    const signal = new AbortController().signal;
    const openRes = (await mznStore.execute(
      { action: 'openAsset', manifestUrl: 'https://example.test/bim/bottom/china_zun_bottom.mzn.json' },
      undefined,
      signal
    )) as MznOpenAssetResult;
    assert.ok(openRes.manifest.featureSidecar !== undefined, 'BIM MZN must carry MZFT v3 featureSidecar');
    const fsMeta = openRes.manifest.featureSidecar!;
    const featureDesc = {
      token: 'test-bim-token',
      url: new URL(fsMeta.uri, 'https://example.test/bim/bottom/china_zun_bottom.mzn.json').href,
      total: fsMeta.totalBytes,
      length: fsMeta.directoryBytes,
    };

    const boundsReply = await nativePages.execute({ action: 'readFeatureBounds', ...featureDesc }, signal);
    assert.equal(boundsReply.kind, 'featureBounds');
    assert.equal(boundsReply.bounds.hasFeatureBounds, true);
    assert.equal(boundsReply.bounds.hasNodeBounds, true);
    assert.equal(boundsReply.bounds.hasNodeRefit, true);
    assert.ok(boundsReply.bounds.featureCount > 1000, 'China Zun bottom must expose thousands of features');

    // Pick a real multi-cluster BIM feature and run end-to-end fractureMznFeature!
    const parsedRoot = parseMznRootBin(openRes.rootBuffer, false);
    const refitEntry = boundsReply.bounds.refitGeoms!.find((g) => g.leafCount > 0)!;
    assert.ok(refitEntry !== undefined);
    const refitMeshDir = parsedRoot.directories[refitEntry.geometry]!;
    const refitTopo = buildRefitResourceTopology({
      resourceSlot: 0,
      dynSlotBase: 0,
      nodeBaseWord: 0,
      leafMetaWords: boundsReply.bounds.refitLeafMetaWords!.subarray(
        refitEntry.firstLeaf,
        refitEntry.firstLeaf + refitEntry.leafCount
      ),
      firstEdge: refitEntry.firstEdge,
      mznDirectory: refitMeshDir,
      rootsWordRel: 0,
      rootCount: refitMeshDir.rootCount,
    });
    assert.ok(refitTopo.leafJobs.length > 0);

    // Resolve first feature and fracture it through NativePageStore -> MznFeatureExtractor -> PrimitiveFracturer!
    const pickReply = await nativePages.execute(
      {
        action: 'pickFeature',
        ...featureDesc,
        component: 0,
        geometry: parsedRoot.instances[0]!.meshIndex,
        page: 0,
        cluster: 0,
        triangle: 0,
        vertex: 0,
      },
      signal
    );
    assert.equal(pickReply.kind, 'feature');
    assert.ok(
      pickReply.identity.featureId !== undefined || pickReply.identity.sourcePrimitive !== undefined,
      'pickFeature on China Zun MZN must resolve a real BIM identity'
    );

    const resolveQuery =
      pickReply.identity.featureId !== undefined
        ? { kind: 'feature' as const, featureId: pickReply.identity.featureId }
        : { kind: 'primitive' as const, sourcePrimitive: pickReply.identity.sourcePrimitive! };
    const targetsReply = await nativePages.execute(
      { action: 'resolveFeatureTargets', ...featureDesc, queries: [resolveQuery] },
      signal
    );
    assert.equal(targetsReply.kind, 'featureTargets');
    const match = targetsReply.results[0]?.matches[0];
    assert.ok(match !== undefined);

    const fracReply = await nativePages.execute(
      {
        action: 'fractureMznFeature',
        assetId: openRes.assetId,
        manifestUrl: 'https://example.test/bim/bottom/china_zun_bottom.mzn.json',
        feature: featureDesc,
        geometry: parsedRoot.instances[0]!.meshIndex,
        set: match.set,
        localId: match.localId,
        translucent: false,
        options: {
          pattern: 'auto',
          material: 'concrete',
          pieceCount: 6,
          impulse: 5,
          angularImpulse: 4,
          gravity: 9.81,
          allowSecondaryFracture: true,
          maxFractureLevel: 2,
        },
      },
      signal
    );
    assert.equal(fracReply.kind, 'fracturePackage');
    assert.ok(fracReply.package.pieceCount >= 2, 'fractureMznFeature must slice real BIM mesh into pieces');
    assert.ok(
      fracReply.package.indices.length >= 6,
      'fractureMznFeature must emit non-empty shard triangles'
    );
    assert.ok(fracReply.package.positions.length >= 9);
  }
});

test('MZN v1 expands Zstd-compressed MZRT root body and preserves NANITE_INST_FLAG_Y_UP across style updates', async (t) => {
  // 1. Build a self-contained canonical 0-UV MZRT root buffer and wrap its body with real Zstd framing
  //    (MZRT_FLAG_BODY_ZSTD) so the test runs deterministically without external machine-local artifacts.
  const gridN = 16;
  const positions = new Float32Array(gridN * gridN * 3);
  for (let y = 0; y < gridN; y++) {
    for (let x = 0; x < gridN; x++) {
      const o = (y * gridN + x) * 3;
      positions[o] = x * 2;
      positions[o + 1] = y * 2;
      positions[o + 2] = Math.sin(x * 0.4) * Math.cos(y * 0.4) * 3;
    }
  }
  const indices = new Uint32Array((gridN - 1) * (gridN - 1) * 6);
  let idxOut = 0;
  for (let y = 0; y < gridN - 1; y++) {
    for (let x = 0; x < gridN - 1; x++) {
      const v0 = y * gridN + x;
      indices[idxOut++] = v0;
      indices[idxOut++] = v0 + 1;
      indices[idxOut++] = v0 + gridN + 1;
      indices[idxOut++] = v0;
      indices[idxOut++] = v0 + gridN + 1;
      indices[idxOut++] = v0 + gridN;
    }
  }
  const compiled = compileEngineeringTinToMzn({ name: 'zstd_root_fixture', positions, indices });
  const canonicalBuf = compiled.rootBin.buffer.slice(
    compiled.rootBin.byteOffset,
    compiled.rootBin.byteOffset + compiled.rootBin.byteLength
  );
  const bodySlice = new Uint8Array(canonicalBuf, MZRT_HEADER_BYTES);
  const zstdBody = zlib.zstdCompressSync(bodySlice);
  const wireBuf = new ArrayBuffer(MZRT_HEADER_BYTES + 4 + zstdBody.byteLength);
  const wireBytes = new Uint8Array(wireBuf);
  wireBytes.set(new Uint8Array(canonicalBuf, 0, MZRT_HEADER_BYTES), 0);
  const wireHdr = new Uint32Array(wireBuf, 0, 16);
  wireHdr[3] = (wireHdr[3]! | MZRT_FLAG_BODY_ZSTD) >>> 0;
  new DataView(wireBuf, MZRT_HEADER_BYTES, 4).setUint32(0, zstdBody.byteLength, true);
  wireBytes.set(zstdBody, MZRT_HEADER_BYTES + 4);

  assert.notEqual(wireHdr[3]! & MZRT_FLAG_BODY_ZSTD, 0, 'Wire root.bin must carry MZRT_FLAG_BODY_ZSTD');
  const expanded = await expandMzrtRootBuffer(wireBuf, new AbortController().signal);
  assert.ok(expanded.byteLength > wireBuf.byteLength, 'Expanded MZRT must be larger than wire Zstd frame');
  assert.equal(
    new Uint32Array(expanded, 0, 16)[3]! & MZRT_FLAG_BODY_ZSTD,
    0,
    'Expanded buffer clears Zstd bit'
  );
  assert.deepEqual(
    new Uint8Array(expanded),
    new Uint8Array(canonicalBuf),
    'Expanded MZRT must match canonical uncompressed bytes identically'
  );
  const parsed = parseMznRootBin(expanded, true);
  assert.equal(parsed.meshes.length, 1);
  assert.equal(parsed.texelCells.length, 0, '0-UV root must omit SPATIAL_TEXEL_TABLE');
  const p0Entry = parsed.pageDirectory[0]!;
  assert.equal(p0Entry.packIndex, MZN_PACK_INLINE_ROOT);
  assert.notEqual(p0Entry.codecId, 2, 'Inline Page 0 under MZRT_FLAG_BODY_ZSTD must not require inner Zstd');
  const p0Slice = new Uint8Array(
    expanded,
    parsed.rootPagesOffset + p0Entry.byteOffset,
    p0Entry.compressedBytes
  );
  const prepackedP0 = await decodeAndPrepackMzpgPage(
    p0Slice,
    {
      globalPageId: p0Entry.globalPageId,
      meshIndex: p0Entry.meshIndex,
      localPageIndex: 0,
      fromCache: false,
      verifyCrc: true,
    },
    new AbortController().signal
  );
  assert.equal(prepackedP0.clusterCount, p0Entry.clusterCount);
  assert.ok(prepackedP0.totalTriangles > 0);
  // Uncompressed pass-through must return the same ArrayBuffer reference unchanged.
  const passthrough = await expandMzrtRootBuffer(expanded, new AbortController().signal);
  assert.equal(passthrough, expanded);
  // Truncated compressed buffer must reject loudly.
  await assert.rejects(
    () => expandMzrtRootBuffer(wireBuf.slice(0, 70), new AbortController().signal),
    RangeError
  );

  // 2. Verify NaniteSceneTable sets and preserves NANITE_INST_FLAG_Y_UP (bit 256) on instance creation & style edits.
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: 4 });
  try {
    const res = scene.registerMznResource(parsed.directories[0]!);
    const instY = scene.addInstance(res, {
      modelMatrix: Matrix4.IDENTITY,
      yUp: true,
      visible: true,
    });
    const instZ = scene.addInstance(res, {
      modelMatrix: Matrix4.IDENTITY,
      yUp: false,
      visible: true,
    });
    const instWords = (scene as unknown as { _instancesBuf: { words: Uint32Array } })._instancesBuf.words;
    assert.notEqual(instWords[instY.instanceId * 16 + 14]! & 256, 0, 'yUp instance must set bit 256');
    assert.equal(instWords[instZ.instanceId * 16 + 14]! & 256, 0, 'zUp instance must keep bit 256 clear');
    scene.setInstanceStyleState(instY, { hasInstanceStyle: true, instStyleWordOffset: 4 });
    scene.setInstanceStyleState(instZ, { hasInstanceStyle: true, instStyleWordOffset: 8 });
    assert.notEqual(
      instWords[instY.instanceId * 16 + 14]! & 256,
      0,
      'setInstanceStyleState must preserve yUp bit 256'
    );
    assert.equal(instWords[instZ.instanceId * 16 + 14]! & 256, 0);
    scene.removeInstance(instY);
    scene.removeInstance(instZ);
    scene.unregisterResource(res);
  } finally {
    scene.destroy();
  }
});

function wrapTextureCapableBackend<T extends { device: GPUDevice }>(backend: T, bc: boolean): T {
  const mockDevice = backend.device as unknown as Record<string, unknown>;
  const origQueue = (mockDevice.queue as Record<string, unknown>) ?? {};
  const origCreateEncoder = backend.device.createCommandEncoder.bind(backend.device);
  const wrappedDevice = new Proxy(mockDevice, {
    get(target, prop) {
      if (prop === 'features') {
        return new Set(bc ? ['texture-compression-bc'] : []);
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
          writeBuffer: (origQueue.writeBuffer as (...args: unknown[]) => void)?.bind(mockDevice.queue) ?? (() => {}),
          writeTexture: () => {},
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  return new Proxy(backend, {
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
  }) as unknown as T;
}

test('P0-1: ALPHA_MASK routes to Whole-Mip PBR for Masked VisRaster, updates SVT/NTC uniforms, and parses glTF alphaCutoff', async (t) => {
  // 1. glTF parser propagates alphaMode === 'MASK' and alphaCutoff.
  const bin = new ArrayBuffer(12 * 3 + 12 * 3 + 8 * 3 + 6);
  const f32 = new Float32Array(bin, 0, 18);
  f32.set([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const u16 = new Uint16Array(bin, 96, 3);
  u16.set([0, 1, 2]);
  const built = buildCompactNanitePbrModel(
    {
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 36 },
        { buffer: 0, byteOffset: 96, byteLength: 6 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      materials: [{ name: 'foliage', alphaMode: 'MASK', alphaCutoff: 0.65, doubleSided: true }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
    },
    [new Uint8Array(bin)]
  );
  assert.equal(built.materials[0]!.alphaMask, true);
  assert.ok(Math.abs(built.materials[0]!.alphaCutoff - 0.65) < 1e-6);

  // 2. NaniteTextureBank routes ALPHA_MASK to Whole-Mip PBR (never SVT/NTC) & tracks hasAlphaMaskMaterials.
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const mockResources = {} as unknown as ResourceClient;
  const texBackend = wrapTextureCapableBackend(fixture.backend, false);
  const bank = await NaniteTextureBank.create(texBackend, mockResources);
  const pool = await NanitePagePool.create(texBackend, { maxBytes: 4 * 1024 * 1024, initialBanks: 1 });
  const vis = await NaniteVisibilityPass.create(texBackend, pool, bank, { deferPbrPipelines: true });
  const ntc = await NtcTextureBank.create(texBackend);
  try {
    assert.equal(bank.hasAlphaMaskMaterials, false);
    const handle = await bank.registerMaterial({
      name: 'cutout_fence',
      alphaMask: true,
      alphaCutoff: 0.6,
      svtEnabled: true,
      svtTileUrlTemplate: 'https://example.test/tiles/{mip}_{x}_{y}.bin',
    });
    assert.equal(bank.hasAlphaMaskMaterials, true);
    assert.equal(bank.hasSvtMaterials, false, 'ALPHA_MASK material must stay on Whole-Mip PBR for Masked VisRaster');
    assert.equal(bank.hasStandardPbrMaterials, true);

    await vis.ensureMaskedVisRasterPipelines();
    const maskedPipelines = (vis as unknown as { _visRasterMaskedPipelines: unknown[] })._visRasterMaskedPipelines;
    assert.equal(maskedPipelines.length, 3, 'Masked VisRaster must compile all 3 cull mode pipelines');
    assert.ok(visRasterMaskedCode.includes('writeVisIdMasked'));
    assert.ok(visRasterMaskedCode.includes('dpdx(in.uv)'));

    bank.releaseMaterial(handle);
    assert.equal(bank.hasAlphaMaskMaterials, false);

    // 3. Direct NaniteSvtBank & NtcTextureBank APIs encode alphaMask bit 14 + cutoff byte cleanly.
    const svt = await bank.ensureSvtBank('rgba8', 256);
    svt.registerMaterial({
      slot: 5,
      name: 'svt_cutout',
      sourceFormat: 'rgba8',
      baseColorFactor: [1, 1, 1, 1],
      roughnessFactor: 0.8,
      metallicFactor: 0,
      doubleSided: true,
      alphaMask: true,
      alphaCutoff: 0.4,
      uvScaleOffset: [1, 1, 0, 0],
      cacheBinding: undefined,
    });
    const svtUints = (svt as unknown as { _uniformUints: Uint32Array })._uniformUints;
    const svtFlags = svtUints[8 + 5 * 16 + 14]!;
    assert.notEqual(svtFlags & 16384, 0, 'SVT uniform must set NANITE_SVT_FLAG_ALPHA_MASK');
    assert.equal((svtFlags >>> 16) & 0xff, Math.round(0.4 * 255));
    svt.unregisterMaterial(5);

    ntc.registerSlot({
      slot: 7,
      baseColorFactor: [1, 1, 1, 0.25],
      roughnessFactor: 0.7,
      metallicFactor: 0,
      doubleSided: false,
      alphaMask: true,
      alphaCutoff: 0.6,
      uvScaleOffset: [1, 1, 0, 0],
    });
    const ntcUints = (ntc as unknown as { _uniformUints: Uint32Array })._uniformUints;
    const ntcBase = 7 * 64;
    assert.notEqual(ntcUints[ntcBase + 15]! & 16384, 0, 'NTC uniform must set NTC_FLAG_ALPHA_MASK');
    assert.equal((ntcUints[ntcBase + 14]! >>> 16) & 0xff, Math.round(0.6 * 255));
    assert.equal(ntcUints[ntcBase + 14]! & 0xff, 0, 'cutoff packing must not clobber numColorMips');
    assert.equal(ntcUints[ntcBase + 15]! >>> 16, 0, 'alphaMask flag must not clobber weightRow');
  } finally {
    ntc.destroy();
    vis.destroy();
    pool.destroy();
    bank.destroy();
  }
});

test('P0-2 & P0-3: MznPageStreamer advances pool epoch on feedback and unpins stationary initial detail pages via releaseExpiredInitialPins', async (t) => {
  const mznDir = path.resolve(process.cwd(), '.tmp', '.build', 'mzn', 'fort8k');
  const fortManifestPath = path.join(mznDir, 'fort8k.mzn.json');
  if (!fs.existsSync(fortManifestPath)) {
    return;
  }

  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const pool = await NanitePagePool.create(fixture.backend, { maxBytes: 8 * 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: pool.geometry.maxBanks });
  const files = new Map<string, Buffer>();
  for (const fname of fs.readdirSync(mznDir)) {
    files.set(`https://example.test/mzn/fort8k/${fname}`, fs.readFileSync(path.join(mznDir, fname)));
  }
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const data = files.get(url);
    if (data === undefined) {
      return new Response('not found', { status: 404 });
    }
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    if (range !== undefined) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      const start = Number(m[1]);
      const end = Number(m[2]);
      return new Response(new Uint8Array(data.subarray(start, end + 1)), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${data.byteLength}` },
      });
    }
    return new Response(new Uint8Array(data), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const store = new MznAssetStore();
  t.after(() => store.clear());
  const openRes = (await store.execute(
    { action: 'openAsset', manifestUrl: 'https://example.test/mzn/fort8k/fort8k.mzn.json' },
    undefined,
    new AbortController().signal
  )) as MznOpenAssetResult;
  const parsedRoot = parseMznRootBin(openRes.rootBuffer, false);
  const meshIdx = parsedRoot.meshes.findIndex((m) => m.localPageCount >= 2);
  assert.ok(meshIdx >= 0);
  const mesh = parsedRoot.meshes[meshIdx]!;
  const dir = parsedRoot.directories[meshIdx]!;

  const mockResources = {
    mzn(req: Parameters<MznAssetStore['execute']>[0], signal?: AbortSignal) {
      const ac = new AbortController();
      signal?.addEventListener('abort', () => ac.abort(), { once: true });
      return {
        id: 1,
        promise: store.execute(req, undefined, ac.signal),
        cancel() {
          ac.abort();
        },
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  let frameSerial = 20;
  const streamer = new MznPageStreamer({
    resources: mockResources,
    pool,
    scene,
    isClosed: () => false,
    nextSubmissionSerial: () => frameSerial + 1,
    recordPickSlots: () => {},
    clearPickSlots: () => {},
    markReselectAndFeedback: () => {},
  });

  const rootPage = openRes.rootPages.find((p) => p.meshIndex === meshIdx)!;
  const rootKey = streamer.allocatePageKey();
  const rootHandle = pool.installPrepackedPage(streamer.pageOwner, rootKey, rootPage)!;
  const res = scene.registerMznResource(dir);
  scene.setPageResidency(res, 0, rootHandle.clusterSlots);
  const inst = scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY });

  const sh = streamer.registerMesh({
    modelId: 99,
    assetId: openRes.assetId,
    instanceId: inst.instanceId,
    meshIndex: meshIdx,
    key: `mesh${meshIdx}`,
    materialName: 'epoch_test',
    resource: res,
    pages: parsedRoot.pageDirectory.slice(mesh.globalPageStart, mesh.globalPageStart + mesh.localPageCount),
    rootPageKey: rootKey,
    rootHandle,
    cullMode: 0,
    blend: false,
    coalesceTargetBytes: 256 * 1024,
    sourceTriangles: 5000,
    rootTriangles: rootPage.totalTriangles,
    levelCount: dir.levelCount,
  });

  const getPoolEpoch = () => (pool as unknown as { _currentEpoch: number })._currentEpoch;
  assert.equal(getPoolEpoch(), 0);

  // Demand page 1 via GPU feedback -> must advance pool epoch and install page 1 with initial pin.
  streamer.recordPageDemand(inst.instanceId, 1, true, false, 8000);
  streamer.applyFeedback(frameSerial);
  assert.equal(getPoolEpoch(), 1, 'applyFeedback must advance NanitePagePool epoch');

  await new Promise<void>((r) => setTimeout(r, 30));
  streamer.drainPendingInstalls();
  const detailPages = sh.getResidentDetailPages();
  assert.equal(detailPages.length, 1);
  const detailHandle = detailPages[0]!.handle;
  assert.equal(detailHandle.pinCount, 1, 'Newly installed detail page starts with initial grace pin');

  // Stationary camera: no further applyFeedback calls, only per-frame releaseExpiredInitialPins(serial).
  // Grace window is 4 frames (initialPinUntilSerial = (20 + 1) + 4 = 25).
  assert.equal(streamer.releaseExpiredInitialPins(24), 0);
  assert.equal(detailHandle.pinCount, 1, 'Initial pin must stay held before grace window retires');
  assert.equal(streamer.releaseExpiredInitialPins(25), 1, 'Initial pin must release once grace serial retires');
  assert.equal(detailHandle.pinCount, 0, 'Detail page must enter LRU once grace window expires');

  // Subsequent feedback epochs without touching page 1 age it into cold evictable LRU state.
  for (let i = 0; i < 6; i++) {
    frameSerial++;
    streamer.applyFeedback(frameSerial);
  }
  assert.ok(getPoolEpoch() >= 7);
  assert.ok(pool.coldEvictableChunkCount() > 0, 'Unreferenced detail page must become cold-evictable');

  sh.unregister();
  scene.removeInstance(inst);
  scene.unregisterResource(res);
  streamer.destroy();
  scene.destroy();
  pool.destroy();
});

test('P0-4 & P0-5: SelectionOutline mask decodes RAW_TRIS / 24 banks, mixed SVT formats downgrade safely, and pipeline Promises retry after failure', async (t) => {
  // P0-4 shader RAW_TRIS decode branch & 24-bank ceiling verification (shared via naniteClusterDecode.wgsl).
  const clusterDecodeSrc = fs.readFileSync(
    path.resolve(
      process.cwd(),
      'src',
      'render',
      'features',
      'virtualGeometry',
      'unified',
      'shaders',
      'common',
      'naniteClusterDecode.wgsl'
    ),
    'utf8'
  );
  assert.ok(
    selectionOutlineNaniteMaskCode.includes('decodeClusterTriangle'),
    'SelectionOutline Nanite mask shader must decode both RAW_TRIS and strip clusters via shared decodeClusterTriangle'
  );
  assert.ok(
    clusterDecodeSrc.includes('((hdr0 >> 17u) & 4u) != 0u'),
    'Shared naniteClusterDecode.wgsl must check NANITE_CLUSTER_FLAG_RAW_TRIS bit'
  );
  const outlinePassSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'render', 'features', 'postProcess', 'SelectionOutlinePass.ts'),
    'utf8'
  );
  assert.ok(
    outlinePassSrc.includes('naniteClusterDecode.wgsl'),
    'SelectionOutlinePass must prepend shared naniteClusterDecode.wgsl'
  );
  assert.ok(
    /MAX_NANITE_BANKS\s*=\s*24\b/.test(outlinePassSrc),
    'SelectionOutlinePass must support all 24 Nanite PagePool banks'
  );

  // P0-5 mixed SVT poolFormat conflict downgrade + pipeline compilation Promise retry.
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const mockResources = {} as unknown as ResourceClient;
  const texBackend = wrapTextureCapableBackend(fixture.backend, false);
  const bank = await NaniteTextureBank.create(texBackend, mockResources);
  const bcBackend = wrapTextureCapableBackend(fixture.backend, true);
  const bcBank = await NaniteTextureBank.create(bcBackend, mockResources);
  const pool = await NanitePagePool.create(texBackend, { maxBytes: 4 * 1024 * 1024, initialBanks: 1 });
  const vis = await NaniteVisibilityPass.create(texBackend, pool, bank, { deferPbrPipelines: true });
  try {
    // Register first SVT material with bc7-bc5 (no tail URLs so initial tail completes cleanly without fetch).
    const m1 = await bcBank.registerMaterial({
      name: 'svt_bc7',
      svtEnabled: true,
      preferCompressed: true,
      svtTileUrlTemplate: 'https://example.test/bc/{mip}_{x}_{y}.bin',
    });
    assert.equal(bcBank.svtBank?.poolFormat, 'bc7-bc5');
    assert.equal(bcBank.hasSvtMaterials, true);

    // Register second SVT material requesting rgba8 while bc7-bc5 SVT bank is active -> must downgrade cleanly!
    const m2 = await bcBank.registerMaterial({
      name: 'svt_rgba8_conflict',
      svtEnabled: true,
      preferCompressed: false,
      svtImageTileUrlTemplate: 'https://example.test/img/{mip}_{x}_{y}.webp',
    });
    assert.equal(bcBank.svtBank?.poolFormat, 'bc7-bc5', 'Active SVT bank format must remain intact');
    assert.equal(bcBank.hasStandardPbrMaterials, true, 'Conflicting SVT material must downgrade to Whole-Mip PBR');
    bcBank.releaseMaterial(m2);
    bcBank.releaseMaterial(m1);

    // Verify NaniteVisibilityPass lazy pipeline Promises clear on transient failure and succeed on retry.
    let failNextAcquireModule = true;
    const flakyShaderCompiler = new Proxy(fixture.backend.shaderCompiler, {
      get(target, prop) {
        if (prop === 'acquireModule') {
          return async (...args: Parameters<typeof target.acquireModule>) => {
            if (failNextAcquireModule) {
              failNextAcquireModule = false;
              throw new Error('transient shader compile failure');
            }
            return target.acquireModule(...args);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const flakyBackend = new Proxy(texBackend, {
      get(target, prop) {
        if (prop === 'shaderCompiler') {
          return flakyShaderCompiler;
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as typeof fixture.backend;
    (vis as unknown as { _backend: typeof fixture.backend })._backend = flakyBackend;

    await assert.rejects(() => vis.ensureNtcResolvePipelines(), /transient shader compile failure/);
    await vis.ensureNtcResolvePipelines();
    assert.equal(
      (vis as unknown as { _visResolveNtcPipelines: unknown[] })._visResolveNtcPipelines.length,
      3,
      'ensureNtcResolvePipelines must recover after rejection'
    );

    failNextAcquireModule = true;
    await assert.rejects(() => vis.ensureSvtResolvePipelines('rgba8', 256), /transient shader compile failure/);
    await vis.ensureSvtResolvePipelines('rgba8', 256);
    assert.equal(
      (vis as unknown as { _visResolveSvtPipelines: unknown[] })._visResolveSvtPipelines.length,
      3,
      'ensureSvtResolvePipelines must recover after rejection'
    );

    failNextAcquireModule = true;
    await assert.rejects(() => vis.ensureMaskedVisRasterPipelines(), /transient shader compile failure/);
    await vis.ensureMaskedVisRasterPipelines();
    assert.equal(
      (vis as unknown as { _visRasterMaskedPipelines: unknown[] })._visRasterMaskedPipelines.length,
      3,
      'ensureMaskedVisRasterPipelines must recover after rejection'
    );
  } finally {
    vis.destroy();
    pool.destroy();
    bcBank.destroy();
    bank.destroy();
  }
});

test('P1-1: MznPageStreamer.drainPendingInstalls enforces maxPages budget even when beforePublishPage is async', async (t) => {
  const mznDir = path.resolve(process.cwd(), '.tmp', '.build', 'mzn', 'fort8k');
  const fortManifestPath = path.join(mznDir, 'fort8k.mzn.json');
  if (!fs.existsSync(fortManifestPath)) {
    return;
  }

  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const pool = await NanitePagePool.create(fixture.backend, { maxBytes: 8 * 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: pool.geometry.maxBanks });
  const files = new Map<string, Buffer>();
  for (const fname of fs.readdirSync(mznDir)) {
    files.set(`https://example.test/mzn/fort8k/${fname}`, fs.readFileSync(path.join(mznDir, fname)));
  }
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const data = files.get(url);
    if (data === undefined) {
      return new Response('not found', { status: 404 });
    }
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    if (range !== undefined) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      const start = Number(m[1]);
      const end = Number(m[2]);
      return new Response(new Uint8Array(data.subarray(start, end + 1)), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${data.byteLength}` },
      });
    }
    return new Response(new Uint8Array(data), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const store = new MznAssetStore();
  t.after(() => store.clear());
  const openRes = (await store.execute(
    { action: 'openAsset', manifestUrl: 'https://example.test/mzn/fort8k/fort8k.mzn.json' },
    undefined,
    new AbortController().signal
  )) as MznOpenAssetResult;
  const parsedRoot = parseMznRootBin(openRes.rootBuffer, false);
  const meshIdx = parsedRoot.meshes.findIndex((m) => m.localPageCount >= 5);
  assert.ok(meshIdx >= 0);
  const mesh = parsedRoot.meshes[meshIdx]!;
  const dir = parsedRoot.directories[meshIdx]!;

  // Fetch 4 detail pages beforehand, then enqueue them directly into pending installs to test frame cap.
  const detailGids = [1, 2, 3, 4].map((lp) => parsedRoot.pageDirectory[mesh.globalPageStart + lp]!.globalPageId);
  const fetched = (await store.execute(
    {
      action: 'fetchPages',
      assetId: openRes.assetId,
      globalPageIds: detailGids,
      coalesceTargetBytes: 256 * 1024,
    },
    undefined,
    new AbortController().signal
  )) as MznFetchPagesResult;
  assert.equal(fetched.pages.length, 4);

  let gateInvocations = 0;
  const pendingResolvers: ((ok: boolean) => void)[] = [];
  const streamer = new MznPageStreamer({
    resources: {} as unknown as ResourceClient,
    pool,
    scene,
    isClosed: () => false,
    nextSubmissionSerial: () => 5,
    recordPickSlots: () => {},
    clearPickSlots: () => {},
    markReselectAndFeedback: () => {},
  });
  const rootPage = openRes.rootPages.find((p) => p.meshIndex === meshIdx)!;
  const rootKey = streamer.allocatePageKey();
  const rootHandle = pool.installPrepackedPage(streamer.pageOwner, rootKey, rootPage)!;
  const res = scene.registerMznResource(dir);
  scene.setPageResidency(res, 0, rootHandle.clusterSlots);
  const inst = scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY });

  try {
    const sh = streamer.registerMesh({
      modelId: 101,
      assetId: openRes.assetId,
      instanceId: inst.instanceId,
      meshIndex: meshIdx,
      key: `mesh${meshIdx}`,
      materialName: 'budget_test',
      resource: res,
      pages: parsedRoot.pageDirectory.slice(mesh.globalPageStart, mesh.globalPageStart + mesh.localPageCount),
      rootPageKey: rootKey,
      rootHandle,
      cullMode: 0,
      blend: false,
      coalesceTargetBytes: 256 * 1024,
      sourceTriangles: 5000,
      rootTriangles: rootPage.totalTriangles,
      levelCount: dir.levelCount,
      needsBeforePublish: () => true,
      beforePublishPage: () => {
        gateInvocations++;
        return new Promise<boolean>((resolve) => {
          pendingResolvers.push(resolve);
        });
      },
    });

    const entry = Array.from((streamer as unknown as { _uniqueEntries: Set<unknown> })._uniqueEntries)[0]!;
    const queue = (streamer as unknown as { _pendingInstalls: unknown[] })._pendingInstalls;
    for (const page of fetched.pages) {
      queue.push({ meshEntry: entry, page, elapsedMs: 1 });
    }

    // Budget cap = 2 pages: must process strictly 2 pages even though beforePublishPage hasn't resolved yet.
    const processed1 = streamer.drainPendingInstalls(2, 64 * 1024 * 1024);
    assert.equal(processed1, 2, 'drainPendingInstalls must enforce maxPages during async beforePublishPage');
    assert.equal(gateInvocations, 2);
    assert.equal(streamer.pendingInstallCount, 2, 'Remaining 2 pages must wait for the next frame budget');

    const processed2 = streamer.drainPendingInstalls(2, 64 * 1024 * 1024);
    assert.equal(processed2, 2);
    assert.equal(gateInvocations, 4);
    assert.equal(streamer.pendingInstallCount, 0);

    for (const r of pendingResolvers) {
      r(true);
    }
    await new Promise<void>((r) => setTimeout(r, 10));
    assert.equal(sh.getResidentDetailPages().length, 4);
    sh.unregister();
  } finally {
    scene.removeInstance(inst);
    scene.unregisterResource(res);
    streamer.destroy();
    scene.destroy();
    pool.destroy();
  }
});

test('P1-2 & P1-3: MZRT SPATIAL_TEXEL_TABLE parses meshIndex, style controller preserves baseVisible=false, and NaniteSceneTable deduplicates transforms in O(1) without sparse holes', async (t) => {
  // 1. P1-2a: Verify parseMznRootBin parses MZRT_TEXEL_FLAG_HAS_MESH_INDEX per-cell meshIndex.
  const mznDir = path.resolve(process.cwd(), '.tmp', '.build', 'mzn', 'fort8k');
  const fortRootPath = path.join(mznDir, 'fort8k.root.bin');
  if (fs.existsSync(fortRootPath)) {
    const raw = fs.readFileSync(fortRootPath);
    const expanded = await expandMzrtRootBuffer(
      raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
      new AbortController().signal
    );
    const parsedLegacy = parseMznRootBin(expanded, false);
    assert.ok(parsedLegacy.texelCells.length > 0);
    // Append a trailing meshIndex array & set MZRT_TEXEL_FLAG_HAS_MESH_INDEX on a cloned buffer.
    const hdr = new Uint32Array(expanded, 0, 16);
    const texelOff = hdr[12]!;
    const texelLen = hdr[13]!;
    const cellCount = new DataView(expanded).getUint32(texelOff, true);
    const extraBytes = Math.ceil((cellCount * 4) / 16) * 16;
    const patched = new ArrayBuffer(expanded.byteLength + extraBytes);
    new Uint8Array(patched).set(new Uint8Array(expanded));
    const pDv = new DataView(patched);
    pDv.setUint32(8, patched.byteLength, true); // totalBytes
    pDv.setUint32(52, texelLen + extraBytes, true); // texelLen
    pDv.setUint32(texelOff + 4, MZRT_TEXEL_FLAG_HAS_MESH_INDEX, true);
    const idxBase = texelOff + 16 + cellCount * 32;
    for (let i = 0; i < cellCount; i++) {
      pDv.setUint32(idxBase + i * 4, i % 3, true);
    }
    const parsedWithMesh = parseMznRootBin(patched, false);
    assert.equal(parsedWithMesh.texelCells.length, cellCount);
    for (let i = 0; i < cellCount; i++) {
      assert.equal(parsedWithMesh.texelCells[i]!.meshIndex, i % 3);
    }
  }

  // 2. P1-2b & P1-3: baseVisible=false survives syncTileVisibility + O(1) transform hashing & dense release.
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const pool = await NanitePagePool.create(fixture.backend, { maxBytes: 4 * 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: pool.geometry.maxBanks });
  const stylePool = new NaniteFeatureStylePool(fixture.backend);
  const styles = new NaniteStyleController(
    stylePool,
    pool,
    scene,
    {} as unknown as ResourceClient,
    () => 1,
    () => {}
  );
  try {
    const built = clusterizeIndexedMeshToCompactNanite({
      key: 'p1-unit',
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
      cullMode: 0,
      blend: false,
    });
    const res = scene.registerMznResource(built.directory);

    // P1-2b: Hidden instance (baseVisible: false) must remain hidden after model visibility toggle false -> true.
    let tileVisible = true;
    const visInst = scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY, visible: true });
    const hidInst = scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY, visible: false });
    styles.registerTile({
      modelId: 500,
      featureDescriptor: undefined,
      components: [
        {
          component: 0,
          geometry: 0,
          modelMatrix: Matrix4.IDENTITY,
          baseBlend: false,
          baseAlpha: 1,
          baseVisible: true,
          getActiveInstance: () => visInst,
        },
        {
          component: 1,
          geometry: 0,
          modelMatrix: Matrix4.IDENTITY,
          baseBlend: false,
          baseAlpha: 1,
          baseVisible: false,
          getActiveInstance: () => hidInst,
        },
      ],
      isVisible: () => tileVisible,
      getResidentPagesForGeometry: () => [],
    });
    assert.equal(scene.activeInstanceCount, 1);
    tileVisible = false;
    styles.syncTileVisibility(500);
    assert.equal(scene.activeInstanceCount, 0);
    tileVisible = true;
    styles.syncTileVisibility(500);
    assert.equal(
      scene.activeInstanceCount,
      1,
      'syncTileVisibility must not unhide instances whose MZRT baseVisible is false'
    );
    styles.unregisterTile(500);
    scene.removeInstance(visInst);
    scene.removeInstance(hidInst);

    // P1-3: 3,000 unique transforms + duplicates + release without sparse array holes.
    const t0 = performance.now();
    const handles = [];
    for (let i = 0; i < 1500; i++) {
      const ang = (i + 1) * 0.0017;
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const m = Matrix4.fromRowMajorArray([c, -s, 0, i, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      handles.push(scene.addInstance(res, { modelMatrix: m }));
      // Duplicate linear basis with different translation -> must reuse transform slot via O(1) hash lookup.
      const mDup = Matrix4.fromRowMajorArray([c, -s, 0, i + 10000, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      handles.push(scene.addInstance(res, { modelMatrix: mDup }));
    }
    const elapsedMs = performance.now() - t0;
    assert.equal(scene.diagnostics.transformCount, 1500, 'Duplicate linear bases must deduplicate cleanly');
    assert.ok(elapsedMs < 1500, `Expected O(N) transform acquisition, took ${elapsedMs.toFixed(1)} ms`);

    // Remove half of the transforms and verify NO sparse holes (every index stays an own property).
    for (let i = 0; i < handles.length; i += 4) {
      scene.removeInstance(handles[i]!);
      scene.removeInstance(handles[i + 1]!);
    }
    const xforms = (scene as unknown as { _transforms: unknown[] })._transforms;
    for (let s = 0; s < xforms.length; s++) {
      assert.equal(Object.prototype.hasOwnProperty.call(xforms, s), true, `Transform slot ${s} must not be a sparse hole`);
    }
    for (let i = 0; i < handles.length; i++) {
      if (i % 4 >= 2) {
        scene.removeInstance(handles[i]!);
      }
    }
    const buckets = (scene as unknown as { _transformBuckets: Map<string, number[]> })._transformBuckets;
    assert.equal(buckets.size, 0, 'All transform hash buckets must clean up when references drop to zero');
    scene.unregisterResource(res);
  } finally {
    stylePool.destroy();
    scene.destroy();
    pool.destroy();
  }
});

test('P1-4: MznAssetStore retains busy cache writes on closeAsset and aborts queued openAsset without breaking predecessor lock', async (t) => {
  const store = new MznAssetStore();
  t.after(() => store.clear());

  // 1. Busy cache writes on asset close stay queued and succeed once writer is no longer busy.
  let isBusy = true;
  const writtenBlocks: string[] = [];
  const fakeBinding = {
    storeCachedModelBlock(_model: unknown, blockId: string) {
      if (isBusy) {
        return 'busy' as const;
      }
      writtenBlocks.push(blockId);
      return 'stored' as const;
    },
  };
  (
    store as unknown as {
      _enqueueCacheWrite: (item: unknown) => void;
      _flushCacheWritesForAsset: (assetId: string) => void;
    }
  )._enqueueCacheWrite({
    assetId: 'asset_a',
    binding: fakeBinding,
    model: {},
    blockId: 'p:42',
    bytes: new Uint8Array(new ArrayBuffer(64)),
    ticket: {},
    ttlMs: 60_000,
  });
  (store as unknown as { _flushCacheWritesForAsset: (id: string) => void })._flushCacheWritesForAsset('asset_a');
  const pendingAfterBusy = (store as unknown as { _pendingCacheWrites: unknown[] })._pendingCacheWrites.length;
  assert.equal(pendingAfterBusy, 1, 'Busy cache write must NOT be silently dropped on asset close');

  isBusy = false;
  (store as unknown as { _flushCacheWritesForAsset: (id: string) => void })._flushCacheWritesForAsset('asset_a');
  assert.equal((store as unknown as { _pendingCacheWrites: unknown[] })._pendingCacheWrites.length, 0);
  assert.deepEqual(writtenBlocks, ['p:42']);

  // 2. Queued openAsset aborts immediately on AbortSignal while keeping predecessor lock intact for later callers.
  let releasePred!: () => void;
  const predGate = new Promise<void>((r) => {
    releasePred = r;
  });
  (store as unknown as { _openDecodeTail: Promise<void> })._openDecodeTail = predGate;

  const mznDir = path.resolve(process.cwd(), '.tmp', '.build', 'mzn', 'fort8k');
  const fortManifestPath = path.join(mznDir, 'fort8k.mzn.json');
  if (fs.existsSync(fortManifestPath)) {
    const files = new Map<string, Buffer>();
    for (const fname of fs.readdirSync(mznDir)) {
      files.set(`https://example.test/mzn/fort8k/${fname}`, fs.readFileSync(path.join(mznDir, fname)));
    }
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const data = files.get(url);
      return data === undefined ? new Response('not found', { status: 404 }) : new Response(new Uint8Array(data), { status: 200 });
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    const acB = new AbortController();
    const openB = store.execute(
      { action: 'openAsset', manifestUrl: 'https://example.test/mzn/fort8k/fort8k.mzn.json' },
      undefined,
      acB.signal
    );
    const acC = new AbortController();
    let cCompleted = false;
    const openC = store
      .execute(
        { action: 'openAsset', manifestUrl: 'https://example.test/mzn/fort8k/fort8k.mzn.json' },
        undefined,
        acC.signal
      )
      .then((res) => {
        cCompleted = true;
        return res;
      });

    // Give openB and openC a tick to complete fetch and queue onto _openDecodeTail behind predGate.
    await new Promise<void>((r) => setTimeout(r, 15));
    acB.abort(new DOMException('Cancelled B', 'AbortError'));
    await assert.rejects(() => openB, /Cancelled B/);

    // Crucial: C must NOT have run yet because predecessor lock is still held!
    await new Promise<void>((r) => setTimeout(r, 15));
    assert.equal(cCompleted, false, 'Aborting waiter B must NOT release predecessor lock early for waiter C');

    releasePred();
    const resC = (await openC) as MznOpenAssetResult;
    assert.equal(cCompleted, true);
    assert.equal(resC.action, 'openAsset');
  }
});

test('SvtPoolBankBase unifies SvtTextureBank & NaniteSvtBank and fixes freshSlotFrames leak, lazy growth, and VRAM parity (P2-1)', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 128 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  const origQueue = fixture.backend.device.queue;
  const wrappedDevice = new Proxy(fixture.backend.device, {
    get(target, prop) {
      if (prop === 'createTexture') {
        return (desc: GPUTextureDescriptor) =>
          ({
            label: desc.label ?? '',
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

  const gltfSvt = await SvtTextureBank.create(backend, mockResources, 'bc7-bc5', 256);
  const naniteSvt = await NaniteSvtBank.create(backend, mockResources, 'bc7-bc5', undefined, 256);
  try {
    assert.ok(gltfSvt instanceof SvtPoolBankBase, 'SvtTextureBank must extend SvtPoolBankBase');
    assert.ok(naniteSvt instanceof SvtPoolBankBase, 'NaniteSvtBank must extend SvtPoolBankBase');

    // Register 2 materials on both banks -> identical gpuBytes including pageTable + feedback/readback + uniforms.
    for (const slot of [0, 1]) {
      gltfSvt.registerMaterial({
        slot,
        name: `m${slot}`,
        tileCodec: 'dds-zstd',
        virtualDimension: 4096,
        baseColorFactor: [1, 1, 1, 1],
        roughnessFactor: 0.8,
        metallicFactor: 0,
        doubleSided: false,
        tileUrlTemplate: `https://example.test/m${slot}_{mip}_{x}_{y}.svt`,
      });
      naniteSvt.registerMaterial({
        slot,
        name: `m${slot}`,
        sourceFormat: 'bc7-bc5',
        virtualDimension: 4096,
        baseColorFactor: [1, 1, 1, 1],
        roughnessFactor: 0.8,
        metallicFactor: 0,
        doubleSided: false,
        uvScaleOffset: [1, 1, 0, 0],
        tileUrlTemplate: `https://example.test/m${slot}_{mip}_{x}_{y}.bin`,
        cacheBinding: undefined,
      });
    }
    assert.equal(
      naniteSvt.gpuBytes,
      gltfSvt.gpuBytes,
      'P2-1 Drift #3: NaniteSvtBank and SvtTextureBank must report identical GPU VRAM accounting'
    );
    assert.ok(
      naniteSvt.gpuBytes > 1_400_000,
      'P2-1 Drift #3: NaniteSvtBank.gpuBytes must include feedback/readback/uniform GPU buffers'
    );

    const naniteInternals = naniteSvt as unknown as {
      _lastWantedCount: number;
      _freshSlotFrames: Map<number, unknown>;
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

    // P2-1 Drift #2: A stale high _lastWantedCount (200) must NOT over-grow a 0-slot pool to 16x16 (256)
    // when only 1 tile is actually incoming (must grow lazily to Tier 1 = 8x8 = 64 slots).
    naniteInternals._lastWantedCount = 200;
    naniteInternals._pendingUploads.push({
      kind: 'bc',
      svtIdx: 0,
      mip: 1,
      tx: 0,
      ty: 0,
      key: packSvtTileKey(0, 1, 0, 0),
      data: new Uint8Array(34 * 34 * 16 * 3),
    });
    naniteSvt.pumpPhysicalUploads(1000);
    assert.equal(
      naniteSvt.poolSlotsCapacity,
      64,
      'P2-1 Drift #2: _ensureCapacityForIncoming must grow lazily by hotCount + incomingCount, not _lastWantedCount'
    );
    assert.equal(naniteInternals._freshSlotFrames.size, 1);

    // P2-1 Drift #1: Partial unregisterMaterial(0) while slot 1 stays active MUST clear _freshSlotFrames for freed slots.
    naniteSvt.unregisterMaterial(0);
    assert.equal(
      naniteInternals._freshSlotFrames.size,
      0,
      'P2-1 Drift #1: unregisterMaterial must delete freed slot indices from _freshSlotFrames'
    );
  } finally {
    gltfSvt.destroy();
    naniteSvt.destroy();
  }
});

test('NaniteTextureBank routes distinct-channel UV materials to Whole-Mip PBR and NanitePbrMeshBuilder packs multi-UV sets & SI MznMeshDirectoryView (P2-2 & P2-4)', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const origQueue = fixture.backend.device.queue;
  const wrappedDevice = new Proxy(fixture.backend.device, {
    get(target, prop) {
      if (prop === 'createTexture') {
        return (desc: GPUTextureDescriptor) =>
          ({
            label: desc.label ?? '',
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

  const bank = await NaniteTextureBank.create(backend, mockResources);
  const scene = NaniteSceneTable.create(backend, { maxBanks: 1 });
  try {
    // 1. Distinct per-channel UVs (albedo=UV0, arm=UV1) must NOT route to SVT or NTC — stay on Whole-Mip PBR.
    const distinctSvtHandle = await bank.registerMaterial({
      name: 'distinct_uv_svt',
      svtEnabled: true,
      svtImageTileUrlTemplate: 'https://example.test/t_{mip}_{tx}_{ty}.bin',
      albedoTexCoord: 0,
      armTexCoord: 1,
      normalTexCoord: 0,
    });
    assert.equal(bank.hasSvtMaterials, false, 'P2-2: Distinct albedo/arm UV sets must not route to SVT');
    assert.equal(bank.hasStandardPbrMaterials, true, 'P2-2: Distinct albedo/arm UV sets must stay on Whole-Mip PBR');
    assert.ok(distinctSvtHandle.slot >= 0);

    const distinctNtcHandle = await bank.registerMaterial({
      name: 'distinct_uv_ntc',
      ntcUrl: 'https://example.test/mat.ntc',
      albedoTexCoord: 0,
      armTexCoord: 0,
      normalTexCoord: 2,
    });
    assert.equal(bank.hasNtcSampleMaterials, false, 'P2-2: Distinct normal UV set must not route to NTC-sample');
    assert.ok(distinctNtcHandle.slot >= 0);

    // 2. Unified non-zero UV channel (all channels = UV1) IS allowed on SVT and encodes texCoord=1.
    const unifiedUv1Handle = await bank.registerMaterial({
      name: 'unified_uv1_svt',
      svtEnabled: true,
      svtImageTileUrlTemplate: 'https://example.test/u1_{mip}_{tx}_{ty}.bin',
      albedoTexCoord: 1,
      armTexCoord: 1,
      normalTexCoord: 1,
      preferCompressed: false,
    });
    assert.equal(bank.hasSvtMaterials, true);
    assert.ok((bank.svtBank?.getSvtLayerIndex(unifiedUv1Handle.slot) ?? -1) >= 0);

    // 3. Multi-UV packing round-trip through packCompactTexturedCluster & buildCompactNanitePbrModel (TEXCOORD_0 + TEXCOORD_1)
    //    plus P2-4 SI-meter MznMeshDirectoryView direct registration.
    const positions = new Float32Array([0, 0, 0, 2, 0, 0, 0, 3, 0]);
    const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const uv0 = new Float32Array([0.1, 0.2, 0.8, 0.2, 0.1, 0.9]);
    const uv1 = new Float32Array([0.25, 0.75, 0.5, 0.5, 0.75, 0.25]);
    const indices = new Uint16Array([0, 1, 2]);
    const packed = packCompactTexturedCluster({
      positions,
      normals,
      uvSets: [uv0, uv1],
      indices,
    });
    const hdr0 = packed.words[0]!;
    const uvSetCount = (hdr0 >>> 25) & 7;
    assert.equal(uvSetCount, 2, 'P2-2: hdr0 bits 25..27 must encode 2 UV sets');
    const uvBase = unpackUvWordOffset(packed.words[5]!);
    const floats = new Float32Array(packed.words.buffer, packed.words.byteOffset, packed.words.length);
    const uvStride = 4 + packed.vertexCount;
    const decodeUv = (setIdx: number, vertIdx: number): [number, number] => {
      const b = uvBase + setIdx * uvStride;
      const pk = packed.words[b + 4 + vertIdx]!;
      return [
        floats[b]! + (pk & 0xffff) * floats[b + 2]!,
        floats[b + 1]! + ((pk >>> 16) & 0xffff) * floats[b + 3]!,
      ];
    };
    const [u00, v00] = decodeUv(0, 0);
    const [u10, v10] = decodeUv(1, 0);
    const [u12, v12] = decodeUv(1, 2);
    assert.ok(Math.abs(u00 - 0.1) < 1e-4 && Math.abs(v00 - 0.2) < 1e-4);
    assert.ok(Math.abs(u10 - 0.25) < 1e-4 && Math.abs(v10 - 0.75) < 1e-4);
    assert.ok(Math.abs(u12 - 0.75) < 1e-4 && Math.abs(v12 - 0.25) < 1e-4);

    // Build synthetic glTF binary with TEXCOORD_0 + TEXCOORD_1 and distinct material texCoords.
    const binBytes = new Uint8Array(
      positions.byteLength + normals.byteLength + uv0.byteLength + uv1.byteLength + indices.byteLength
    );
    let off = 0;
    const posOff = off;
    binBytes.set(new Uint8Array(positions.buffer), off);
    off += positions.byteLength;
    const norOff = off;
    binBytes.set(new Uint8Array(normals.buffer), off);
    off += normals.byteLength;
    const uv0Off = off;
    binBytes.set(new Uint8Array(uv0.buffer), off);
    off += uv0.byteLength;
    const uv1Off = off;
    binBytes.set(new Uint8Array(uv1.buffer), off);
    off += uv1.byteLength;
    const idxOff = off;
    binBytes.set(new Uint8Array(indices.buffer), off);

    const model = buildCompactNanitePbrModel(
      {
        buffers: [{ byteLength: binBytes.byteLength }],
        bufferViews: [
          { buffer: 0, byteOffset: posOff, byteLength: positions.byteLength },
          { buffer: 0, byteOffset: norOff, byteLength: normals.byteLength },
          { buffer: 0, byteOffset: uv0Off, byteLength: uv0.byteLength },
          { buffer: 0, byteOffset: uv1Off, byteLength: uv1.byteLength },
          { buffer: 0, byteOffset: idxOff, byteLength: indices.byteLength },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
          { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
          { bufferView: 2, componentType: 5126, count: 3, type: 'VEC2' },
          { bufferView: 3, componentType: 5126, count: 3, type: 'VEC2' },
          { bufferView: 4, componentType: 5123, count: 3, type: 'SCALAR' },
        ],
        materials: [
          {
            name: 'multi_uv_mat',
            pbrMetallicRoughness: {
              baseColorTexture: { index: 0, texCoord: 0 },
              metallicRoughnessTexture: { index: 0, texCoord: 1 },
            },
            normalTexture: { index: 0, texCoord: 1 },
          },
        ],
        meshes: [
          {
            primitives: [
              {
                attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2, TEXCOORD_1: 3 },
                indices: 4,
                material: 0,
              },
            ],
          },
        ],
        nodes: [{ mesh: 0 }],
        scenes: [{ nodes: [0] }],
        scene: 0,
      },
      [binBytes]
    );
    assert.equal(model.primitives.length, 1);
    const prim = model.primitives[0]!;
    assert.equal(prim.material.albedoTexCoord, 0);
    assert.equal(prim.material.armTexCoord, 1);
    assert.equal(prim.material.normalTexCoord, 1);
    assert.equal((prim.clusters[0]!.words[0]! >>> 25) & 7, 2);

    // P2-4: directory is directly an SI-meter MznMeshDirectoryView with maxParentLodError=Infinity.
    assert.equal(prim.directory.localPageCount, 1);
    assert.equal(prim.directory.nodeFloats[11], Infinity);
    // Box center X = (0 + 2)/2 = 1.0m, extent X = 1.0m (NOT 100cm!).
    assert.ok(Math.abs(prim.directory.nodeFloats[4]! - 1.0) < 1e-5);
    assert.ok(Math.abs(prim.directory.nodeFloats[8]! - 1.0) < 1e-5);
    const res = scene.registerMznResource(prim.directory);
    assert.equal(res.pageCount, 1);
    scene.unregisterResource(res);

    bank.releaseMaterial(distinctSvtHandle);
    bank.releaseMaterial(distinctNtcHandle);
    bank.releaseMaterial(unifiedUv1Handle);
  } finally {
    scene.destroy();
    bank.destroy();
  }
});

test('GPU Instancing: MZRT_FLAG_COMPACT_INSTANCES (f32 + f64 + Rust artifact), EXT_mesh_gpu_instancing, shared requestSpan, setInstanceTransform, and shared pinned chunks', async (t) => {
  // 1. Synthetic MZRT_FLAG_COMPACT_INSTANCES parser tests (both f32 relative and f64 ECEF span modes).
  const buildSyntheticCompactMzrt = (useF64: boolean): ArrayBuffer => {
    const instCount = 2;
    const linearCount = 1;
    const sceneOrigin: [number, number, number] = [100.0, 200.0, 300.0];
    const translations: [number, number, number][] = useF64
      ? [
          [-2177800.125, 4388500.25, 4070200.5],
          [-2152800.0, 4370500.75, 4079701.25],
        ]
      : [
          [1.5, -2.25, 3.75],
          [-4.0, 5.5, 6.25],
        ];
    const compactFlags =
      (useF64 ? MZRT_COMPACT_FLAG_F64_TRANSLATIONS : 0) |
      MZRT_COMPACT_FLAG_MATERIAL_OVERRIDES |
      MZRT_COMPACT_FLAG_COMPONENT_IDS |
      MZRT_COMPACT_FLAG_U32_FLAGS;

    // Build minimal valid 1-mesh MZDR (1 node, 1 root, 1 cluster, 1 page, 1 group, 1 part, 0 parents).
    const mzdrWords = 12 + 64 + 1 + 6 + 2 + 6 + 1 + 6 + 1; // 99 words = 396 B -> align to 16 B = 400 B
    const mzdrBytes = Math.ceil((mzdrWords * 4) / 16) * 16;
    const mzdrBuf = new Uint32Array(mzdrBytes / 4);
    mzdrBuf[0] = 0x52445a4d; // MZDR_MAGIC
    mzdrBuf[1] = 1; // MZDR_VERSION
    mzdrBuf[2] = 1; // nodeCount
    mzdrBuf[3] = 1; // rootCount
    mzdrBuf[4] = 1; // clusterCount
    mzdrBuf[5] = 1; // groupCount
    mzdrBuf[6] = 1; // partCount
    mzdrBuf[7] = 0; // parentCount
    mzdrBuf[8] = 1; // groupPageLinkCount
    mzdrBuf[9] = 1; // locationCount
    mzdrBuf[10] = 0; // parentClusterCount
    mzdrBuf[11] = 1; // levelCount
    // pageClusterOffsets at 12 + 64 + 1 + 6 = 83: [0, 1]
    mzdrBuf[83] = 0;
    mzdrBuf[84] = 1;

    // Build SCENE_TABLE (16 B header + 96 B mesh0 + 32 B origin + compact SoA columns).
    const sceneTmp = new ArrayBuffer(1024);
    const sdv = new DataView(sceneTmp);
    let p = 0;
    sdv.setUint32(p, 1, true); // meshCount
    sdv.setUint32(p + 4, instCount, true); // instanceCount
    sdv.setUint32(p + 8, linearCount, true); // uniqueLinearCount
    sdv.setUint32(p + 12, compactFlags, true); // compactFlags
    p += 16;
    // Mesh 0 record (96 B): localPageCount=1 at +68, mzdrRelOff=0 at +88, mzdrRelLen=mzdrBytes at +92
    sdv.setUint32(p + 68, 1, true);
    sdv.setUint32(p + 88, 0, true);
    sdv.setUint32(p + 92, mzdrBytes, true);
    p += 96;
    // sceneOrigin (24 B) + 8 B reserved
    sdv.setFloat64(p, sceneOrigin[0], true);
    sdv.setFloat64(p + 8, sceneOrigin[1], true);
    sdv.setFloat64(p + 16, sceneOrigin[2], true);
    p += 32;
    // Linear SoA (9 * linearCount * f32)
    const linVals = [2, 0, 0, 0, 3, 0, 0, 0, 4];
    for (let k = 0; k < 9; k++) {
      sdv.setFloat32(p, linVals[k]!, true);
      p += 4;
    }
    // Translations SoA (align 8 if f64)
    if (useF64 && p % 8 !== 0) {
      p += 8 - (p % 8);
    }
    for (let axis = 0; axis < 3; axis++) {
      for (let i = 0; i < instCount; i++) {
        if (useF64) {
          sdv.setFloat64(p, translations[i]![axis]!, true);
          p += 8;
        } else {
          sdv.setFloat32(p, translations[i]![axis]!, true);
          p += 4;
        }
      }
    }
    // linearIndices (u16, align 4)
    sdv.setUint16(p, 0, true);
    sdv.setUint16(p + 2, 0, true);
    p += 4;
    // meshIndices (u16, align 4)
    sdv.setUint16(p, 0, true);
    sdv.setUint16(p + 2, 0, true);
    p += 4;
    // optional materialOverrides (u32)
    sdv.setUint32(p, 0xffffffff, true);
    sdv.setUint32(p + 4, 7, true);
    p += 8;
    // optional componentIds (u32)
    sdv.setUint32(p, 10, true);
    sdv.setUint32(p + 4, 20, true);
    p += 8;
    // optional flags (u32)
    sdv.setUint32(p, 1, true);
    sdv.setUint32(p + 4, 3, true);
    p += 8;
    const sceneLen = Math.ceil(p / 16) * 16;

    const sceneOff = MZRT_HEADER_BYTES;
    const mzdrOff = sceneOff + sceneLen;
    const total = mzdrOff + mzdrBytes;
    const out = new ArrayBuffer(total);
    const outU8 = new Uint8Array(out);
    outU8.set(new Uint8Array(sceneTmp, 0, p), sceneOff);
    outU8.set(new Uint8Array(mzdrBuf.buffer), mzdrOff);

    const hdr = new Uint32Array(out, 0, 16);
    hdr[0] = MZRT_MAGIC;
    hdr[1] = MZRT_VERSION;
    hdr[2] = total;
    hdr[3] = MZRT_FLAG_COMPACT_INSTANCES;
    hdr[4] = sceneOff;
    hdr[5] = sceneLen;
    hdr[6] = mzdrOff;
    hdr[7] = mzdrBytes;
    hdr[8] = total;
    hdr[9] = 0;
    hdr[10] = total;
    hdr[11] = 0;
    hdr[12] = total;
    hdr[13] = 0;
    hdr[14] = 0;
    hdr[15] = crc32Ieee(new Uint8Array(out, MZRT_HEADER_BYTES));
    return out;
  };

  for (const useF64 of [false, true]) {
    const raw = buildSyntheticCompactMzrt(useF64);
    const parsed = parseMznRootBin(raw, true);
    assert.equal(parsed.instances.length, 2);
    const i0 = parsed.instances[0]!;
    const i1 = parsed.instances[1]!;
    assert.equal(i0.meshIndex, 0);
    assert.equal(i0.materialOverride, 0xffffffff);
    assert.equal(i1.materialOverride, 7);
    assert.equal(i0.componentId, 10);
    assert.equal(i1.componentId, 20);
    assert.equal(i0.flags, 1);
    assert.equal(i1.flags, 3);
    assert.equal(i0.linearColMajor[0], 2);
    assert.equal(i0.linearColMajor[4], 3);
    assert.equal(i0.linearColMajor[8], 4);
    if (useF64) {
      assert.ok(Math.abs(i1.translation[0] - -2152800.0) < 1e-6);
      assert.ok(Math.abs(i1.translation[1] - 4370500.75) < 1e-6);
      assert.ok(Math.abs(i1.translation[2] - 4079701.25) < 1e-6);
    } else {
      assert.ok(Math.abs(i0.translation[0] - 101.5) < 1e-5);
      assert.ok(Math.abs(i0.translation[1] - 197.75) < 1e-5);
      assert.ok(Math.abs(i0.translation[2] - 303.75) < 1e-5);
    }
  }

  // 2. Real Rust model-nanite cross-stack round-trip on top_instanced.{root.bin,mzft} if present.
  const rustOutDir = path.resolve('.tmp/.build/instanced_mzn_test');
  const rustRootPath = path.join(rustOutDir, 'top_instanced.root.bin');
  const rustMzftPath = path.join(rustOutDir, 'top_instanced.mzft');
  if (fs.existsSync(rustRootPath) && fs.existsSync(rustMzftPath)) {
    const rawFile = fs.readFileSync(rustRootPath);
    const rawBuf = rawFile.buffer.slice(rawFile.byteOffset, rawFile.byteOffset + rawFile.byteLength);
    const expanded = await expandMzrtRootBuffer(rawBuf, new AbortController().signal);
    const parsed = parseMznRootBin(expanded, true);
    assert.equal(parsed.meshes.length, 1026);
    assert.equal(parsed.instances.length, 14748);
    assert.ok((parsed.flags & MZRT_FLAG_COMPACT_INSTANCES) !== 0);
    // Inline Page 0 must be single-pass unwrapped (codecId = 1, zero nested Zstd).
    let inlineChecked = 0;
    for (let pi = 0; pi < parsed.pageDirectory.length && inlineChecked < 16; pi++) {
      const entry = parsed.pageDirectory[pi]!;
      if (entry.packIndex === MZN_PACK_INLINE_ROOT) {
        assert.equal(entry.codecId, 1, 'Inline Page 0 inside body-Zstd root.bin must use unwrapped codecId=1');
        const slice = new Uint8Array(
          parsed.buffer,
          parsed.rootPagesOffset + entry.byteOffset,
          entry.compressedBytes
        );
        const decoded = await decodeAndPrepackMzpgPage(
          slice,
          {
            globalPageId: entry.globalPageId,
            meshIndex: entry.meshIndex,
            localPageIndex: entry.localPageIndex,
            fromCache: false,
            verifyCrc: true,
          },
          new AbortController().signal
        );
        assert.ok(decoded.clusterCount > 0);
        inlineChecked++;
      }
    }
    assert.ok(inlineChecked > 0);

    // Real MZFT v3 dual-scope check (Geometry Bucket A + Instance Bucket B/C/D + multi-material resolveTargets).
    const mzftBytes = new Uint8Array(fs.readFileSync(rustMzftPath));
    const mzftDv = new DataView(mzftBytes.buffer, mzftBytes.byteOffset, mzftBytes.byteLength);
    const dirBytes = mzftDv.getUint32(12, true);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const hdr = (init?.headers as Record<string, string> | undefined)?.Range ?? '';
      const m = /^bytes=(\d+)-(\d+)$/.exec(hdr);
      const start = m ? Number(m[1]) : 0;
      const end = m ? Number(m[2]) + 1 : mzftBytes.byteLength;
      return new Response(mzftBytes.slice(start, end), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end - 1}/${mzftBytes.byteLength}` },
      });
    }) as typeof fetch;
    try {
      const reader = new MzftReader();
      const desc = {
        token: 'top-instanced-test',
        url: 'https://local.test/top_instanced.mzft',
        total: mzftBytes.byteLength,
        length: dirBytes,
      };
      // Check an instanced component (componentId = 7 is first Bucket B/C/D instance)
      const instHit = await reader.read(
        { ...desc, component: 7, geometry: parsed.instances[7]!.meshIndex, page: 0, cluster: 0, triangle: 0, vertex: 0 },
        new AbortController().signal
      );
      assert.ok(instHit.featureId !== undefined, 'Instanced component must resolve featureId from MZFT v3 table 2');
      const resolved = await reader.resolveTargets(
        {
          ...desc,
          queries: [
            { kind: 'feature', featureId: instHit.featureId },
            { kind: 'all' },
          ],
        },
        new AbortController().signal
      );
      assert.equal(resolved.length, 2);
      const singleMatches = resolved[0]!.matches;
      assert.ok(singleMatches.length >= 1);
      assert.equal(singleMatches[0]!.setKind, 1);
      assert.ok(singleMatches[0]!.constantComponents.includes(7));
      const allInstMatch = resolved[1]!.matches.find((m) => m.setKind === 1);
      assert.ok(allInstMatch !== undefined, 'all query must return Instance-scope components for explode');
      assert.ok(allInstMatch.constantComponents.length > 14000);
      assert.equal(
        allInstMatch.constantComponentLocalIds?.length,
        allInstMatch.constantComponents.length,
        'all query must include parallel constantComponentLocalIds for multi-material rigid grouping'
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // 3. Direct GLB EXT_mesh_gpu_instancing + EXT_instance_features + EXT_structural_metadata + BLEND alpha preservation.
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const nor = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const idx = new Uint16Array([0, 1, 2]);
  const instT = new Float32Array([10, 0, 0, 20, 5, 0, 30, 10, 2, 40, 15, 4]);
  const instS = new Float32Array([1, 1, 1, 2, 1, 0.5, 1, 3, 1, 0.5, 2, 4]);
  const instFids = new Uint16Array([0, 1, 2, 3]);
  const propPrimIds = new Uint32Array([9001, 9002, 9003, 9004]);
  const totalBytes =
    pos.byteLength +
    nor.byteLength +
    idx.byteLength +
    2 + // pad u16 idx to 4B
    instT.byteLength +
    instS.byteLength +
    instFids.byteLength +
    propPrimIds.byteLength;
  const glbBuf = new Uint8Array(totalBytes);
  let bo = 0;
  const oPos = bo;
  glbBuf.set(new Uint8Array(pos.buffer), bo);
  bo += pos.byteLength;
  const oNor = bo;
  glbBuf.set(new Uint8Array(nor.buffer), bo);
  bo += nor.byteLength;
  const oIdx = bo;
  glbBuf.set(new Uint8Array(idx.buffer), bo);
  bo += idx.byteLength + 2;
  const oT = bo;
  glbBuf.set(new Uint8Array(instT.buffer), bo);
  bo += instT.byteLength;
  const oS = bo;
  glbBuf.set(new Uint8Array(instS.buffer), bo);
  bo += instS.byteLength;
  const oFid = bo;
  glbBuf.set(new Uint8Array(instFids.buffer), bo);
  bo += instFids.byteLength;
  const oProp = bo;
  glbBuf.set(new Uint8Array(propPrimIds.buffer), bo);

  const builtInst = buildCompactNanitePbrModel(
    {
      buffers: [{ byteLength: glbBuf.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: oPos, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: oNor, byteLength: nor.byteLength },
        { buffer: 0, byteOffset: oIdx, byteLength: idx.byteLength },
        { buffer: 0, byteOffset: oT, byteLength: instT.byteLength },
        { buffer: 0, byteOffset: oS, byteLength: instS.byteLength },
        { buffer: 0, byteOffset: oFid, byteLength: instFids.byteLength },
        { buffer: 0, byteOffset: oProp, byteLength: propPrimIds.byteLength },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
        { bufferView: 3, componentType: 5126, count: 4, type: 'VEC3' },
        { bufferView: 4, componentType: 5126, count: 4, type: 'VEC3' },
        { bufferView: 5, componentType: 5123, count: 4, type: 'SCALAR' },
      ],
      extensions: {
        EXT_structural_metadata: {
          schema: {
            classes: {
              inst: { properties: { primitiveId: { type: 'SCALAR', componentType: 'UINT32' } } },
            },
          },
          propertyTables: [{ class: 'inst', count: 4, properties: { primitiveId: { values: 6 } } }],
        },
      },
      materials: [
        { name: 'glass', alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorFactor: [0.6, 0.8, 0.9, 0.851] } },
        { name: 'cutout_zero', alphaMode: 'MASK', alphaCutoff: 0.5, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.1] } },
      ],
      meshes: [
        {
          primitives: [
            { attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 },
            { attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 1 },
          ],
        },
      ],
      nodes: [
        {
          translation: [0, 0, 100],
          children: [1],
        },
        {
          mesh: 0,
          extensions: {
            EXT_mesh_gpu_instancing: {
              attributes: { TRANSLATION: 3, SCALE: 4, _FEATURE_ID_0: 5 },
            },
            EXT_instance_features: {
              featureIds: [{ featureCount: 4, attribute: 0, propertyTable: 0 }],
            },
          },
        },
      ],
      scenes: [{ nodes: [0] }],
      scene: 0,
    },
    [glbBuf]
  );

  // Textureless cutout material (alpha=0.1 < cutoff=0.5) must be discarded; glass primitive deduplicated with 4 instances.
  assert.equal(builtInst.primitives.length, 1);
  const gPrim = builtInst.primitives[0]!;
  assert.equal(gPrim.material.translucent, true);
  assert.ok(Math.abs(gPrim.material.baseColorFactor[3] - 0.851) < 1e-6, 'Real BLEND alpha must be preserved');
  assert.equal(gPrim.instances?.length, 4);
  assert.equal(gPrim.instances![1]!.featureId, 9002);
  assert.equal(gPrim.instances![1]!.worldMatrix[0], 2);
  assert.equal(gPrim.instances![1]!.worldMatrix[10], 0.5);
  assert.equal(gPrim.instances![1]!.worldMatrix[12], 20);
  assert.equal(gPrim.instances![1]!.worldMatrix[14], 100);

  // 4. NaniteSceneTable per-resource request dedup, setInstanceTransform fast/general paths, and shared pinned chunks.
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);
  const pool = await NanitePagePool.create(fixture.backend, { maxBytes: 8 * 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: 1 });
  try {
    // 20 tiny single-cluster pages installed with sharePinnedChunk pack into a small shared chunk count.
    const pinnedPages = [];
    const owner = { onPageEvicted() {} };
    for (let i = 0; i < 20; i++) {
      const p = pool.installCompactPage(owner, 9000 + i, gPrim.clusters, { sharePinnedChunk: true });
      assert.ok(p !== undefined);
      pinnedPages.push(p);
    }
    assert.ok(pool.diagnostics.usedChunks <= 4, `Expected <= 4 shared chunks for 20 tiny pages, got ${pool.diagnostics.usedChunks}`);
    for (const p of pinnedPages) {
      pool.releasePage(p, true);
    }
    assert.equal(pool.diagnostics.usedChunks, 0);

    // 50 instances sharing 1 resource yield exactly 1 representative in forEachLiveInstanceRequest.
    const res = scene.registerMznResource(gPrim.directory);
    const handles = [];
    for (let i = 0; i < 50; i++) {
      handles.push(scene.addInstance(res, { modelMatrix: Matrix4.fromTranslation(new Cartesian3(i * 10, 0, 0)) }));
    }
    let reqCalls = 0;
    scene.forEachLiveInstanceRequest(() => {
      reqCalls++;
    });
    assert.equal(reqCalls, 1, 'forEachLiveInstanceRequest must deduplicate to 1 rep per live resource');
    // Hiding first rep still yields a visible rep; hiding all yields 0.
    scene.setInstanceVisible(handles[0]!, false);
    reqCalls = 0;
    scene.forEachLiveInstanceRequest(() => {
      reqCalls++;
    });
    assert.equal(reqCalls, 1);

    // Translation-only setInstanceTransform keeps transformCount === 1; rotation/scale updates transform slot cleanly.
    assert.equal(scene.diagnostics.transformCount, 1);
    const moved = Matrix4.fromTranslation(new Cartesian3(1234.5, -567.25, 89.125));
    scene.setInstanceTransform(handles[1]!, moved);
    assert.equal(scene.diagnostics.transformCount, 1, 'Translation-only update must keep transform slot unchanged');
    const scaled = Matrix4.fromScale(new Cartesian3(2, 3, 4));
    scene.setInstanceTransform(handles[1]!, scaled);
    assert.equal(scene.diagnostics.transformCount, 2, 'Linear change must allocate new transform slot');
    scene.setInstanceTransform(handles[1]!, moved);
    assert.equal(scene.diagnostics.transformCount, 1, 'Restoring identity linear must release previous transform slot');

    for (const h of handles) {
      scene.removeInstance(h);
    }
    scene.unregisterResource(res);
  } finally {
    scene.destroy();
    pool.destroy();
  }
});

test('Phase 1 (3B): NaniteInstanceExplodePass groups multi-material centroids, skips steady-state dispatches, syncs hidden instances, and restores cleanly with zero leaks', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const built = clusterizeIndexedMeshToCompactNanite({
    key: 'inst-explode-unit',
    positions: new Float32Array([10, 0, 0, 12, 0, 0, 10, 2, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    indices: new Uint32Array([0, 1, 2]),
    cullMode: 0,
    blend: false,
  });

  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: 1 });
  const pass = await NaniteInstanceExplodePass.create(fixture.backend);
  try {
    const res = scene.registerMznResource(built.directory);
    // Resource local AABB center must reflect [10..12, 0..2, 0] -> [11, 1, 0].
    const lc = scene.getResourceLocalCenter(res);
    assert.ok(Math.abs(lc[0] - 11) < 1e-4 && Math.abs(lc[1] - 1) < 1e-4);

    const m0 = Matrix4.fromTranslation(new Cartesian3(100, 200, 300));
    const m1 = Matrix4.fromTranslation(new Cartesian3(120, 200, 300));
    const h0 = scene.addInstance(res, { modelMatrix: m0 });
    const h1 = scene.addInstance(res, { modelMatrix: m1 });

    // Both primitives share featureLocalId = 42 -> rigid multi-material grouping.
    pass.ensureTile(
      7,
      [
        { handle: h0, modelMatrix: m0, featureLocalId: 42 },
        { handle: h1, modelMatrix: m1, featureLocalId: 42 },
      ],
      scene
    );
    assert.equal(pass.activeTileCount, 1);
    assert.equal(pass.totalExplodingInstances, 2);
    assert.ok(scene.gpuExplodeTransformBase >= 1);

    const explodeOpts = {
      enabled: true,
      progress: 0.5,
      radius: 30,
      mode: 'radial' as const,
      spin: 2.0,
      scale: 0.9,
    };
    const enc1 = fixture.backend.device.createCommandEncoder();
    const first = pass.encode(enc1, scene, explodeOpts, [100, 200, 300], [0, 0, 1], 50);
    assert.equal(first, true, 'First encode must dispatch GPU compute');

    // Identical parameters and untouched scene -> steady-state 0-dispatch skip!
    const enc2 = fixture.backend.device.createCommandEncoder();
    const steady = pass.encode(enc2, scene, explodeOpts, [100, 200, 300], [0, 0, 1], 50);
    assert.equal(steady, false, 'Unchanged explode params must skip redundant GPU dispatch');

    // Hiding one instance bumps activeInstanceRevision -> must refresh activeIndices and re-dispatch.
    scene.setInstanceVisible(h0, false);
    assert.equal(scene.getInstanceActiveIndex(h0), -1);
    const enc3 = fixture.backend.device.createCommandEncoder();
    const afterHide = pass.encode(enc3, scene, explodeOpts, [100, 200, 300], [0, 0, 1], 50);
    assert.equal(afterHide, true, 'Visibility change must refresh activeIndices and re-dispatch');

    // Clearing releases all GPU backings and resets explode transform span to 0.
    assert.equal(pass.clearAll(scene), true);
    assert.equal(pass.activeTileCount, 0);
    assert.equal(scene.gpuExplodeTransformBase, 0);

    scene.removeInstance(h0);
    scene.removeInstance(h1);
    scene.unregisterResource(res);
  } finally {
    pass.destroy();
    scene.destroy();
  }
  assert.equal(fixture.stats().backingCount, 0, 'Zero GPU buffer backings may leak after destroy');
});

test('Phase 2 (1-L2): MznManifest hlodCells parsing and NaniteHlodController hysteresis, forced-fine style/explode overrides, and glass accounting', async (t) => {
  const baseManifest = {
    format: 'mzn-v1',
    version: 1,
    coordinateSystem: { upAxis: 'Y', units: 'meters', boundsMin: [-20, 0, -20], boundsMax: [20, 40, 20] },
    streaming: { pageBudgetBytes: 262144, maxGpuChunksPerPage: 16, packMode: 'range', codec: 'meshopt-zstd' },
    root: { uri: 'a.root.bin', byteLength: 1024, crc32: 0 },
    packs: [],
    materials: [],
    summary: {
      meshCount: 2,
      instanceCount: 6,
      totalPages: 2,
      totalClusters: 2,
      sourceTriangles: 100,
      rootTriangles: 20,
      maxUvSets: 0,
    },
  };

  // 1. Omitted hlodCells remains undefined (backward compatible); valid hlodCells parses cleanly.
  const withoutHlod = readMznManifest(baseManifest);
  assert.equal(withoutHlod.hlodCells, undefined);

  const withHlod = readMznManifest({
    ...baseManifest,
    hlodCells: [
      {
        cellId: 0,
        boundsMin: [-20, 0, -20],
        boundsMax: [0, 40, 20],
        proxyInstanceStart: 4,
        proxyInstanceCount: 1,
        fineInstanceStart: 0,
        fineInstanceCount: 2,
        switchScreenPixels: 240,
      },
    ],
  });
  assert.equal(withHlod.hlodCells?.length, 1);
  assert.equal(withHlod.hlodCells![0]!.switchScreenPixels, 240);
  assert.throws(
    () =>
      readMznManifest({
        ...baseManifest,
        hlodCells: [
          {
            cellId: 0,
            boundsMin: [0, 0, 0],
            boundsMax: [1, 1, 1],
            proxyInstanceStart: 0,
            proxyInstanceCount: 1,
            fineInstanceStart: 0,
            fineInstanceCount: 1,
            switchScreenPixels: 0,
          },
        ],
      }),
    RangeError
  );

  // 2. NaniteHlodController hysteresis, forced-fine overrides, visibility toggle, and glass accounting.
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const built = clusterizeIndexedMeshToCompactNanite({
    key: 'hlod-unit',
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    indices: new Uint32Array([0, 1, 2]),
    cullMode: 0,
    blend: false,
  });

  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: 1 });
  const hlod = new NaniteHlodController(scene);
  try {
    const res = scene.registerMznResource(built.directory);
    // Instances 0..2: fine (0=opaque, 1=glass, 2=glass but style-hidden); Instance 3: proxy glass; 4: proxy opaque.
    const handles = [
      scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY, blend: false, visible: false }),
      scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY, blend: true, visible: false }),
      scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY, blend: true, visible: false }),
      scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY, blend: true, visible: true }),
      scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY, blend: false, visible: true }),
    ];
    let comp2StyleVisible = false;
    hlod.registerModel({
      modelId: 11,
      cells: [
        {
          cellId: 0,
          worldSphere: new BoundingSphere(new Cartesian3(0, 0, 0), 20),
          switchScreenPixels: 200,
          proxyInstanceStart: 3,
          proxyInstanceCount: 2,
          fineInstanceStart: 0,
          fineInstanceCount: 3,
        },
      ],
      instances: handles,
      baseVisible: [true, true, true, false, false],
      baseBlend: [false, true, true, true, false],
      initialVisible: true,
      isComponentStyleVisible: (comp) => (comp === 2 ? comp2StyleVisible : true),
    });

    // Starts in proxy mode: proxy instances visible (1 proxy glass), fine hidden.
    assert.equal(hlod.isFineComponentVisible(11, 0), false);
    assert.equal(hlod.visibleGlassCount, 1);
    assert.equal(scene.activeInstanceCount, 2);

    // Far view (dist = 500, projY = 1.732, H = 720 -> diameterPx = 20 * 1.732 * 720 / 500 = 49.9 px < 200): stays proxy.
    assert.equal(hlod.update({ x: 0, y: 0, z: 500 }, 1.732, 720, false), false);
    assert.equal(hlod.inspectStats().proxyCells, 1);

    // Near view (dist = 100 -> diameterPx = 249.4 px >= 200): promotes to fine (comp 0 & 1 visible, comp 2 style-hidden).
    assert.equal(hlod.update({ x: 0, y: 0, z: 100 }, 1.732, 720, false), true);
    assert.equal(hlod.isFineComponentVisible(11, 0), true);
    assert.equal(hlod.inspectStats().fineCells, 1);
    assert.equal(hlod.visibleGlassCount, 1);
    assert.equal(scene.activeInstanceCount, 2);

    // Hysteresis band (dist = 140 -> diameterPx = 178.1 px, between exit=156 and enter=200): holds fine!
    assert.equal(hlod.update({ x: 0, y: 0, z: 140 }, 1.732, 720, false), false);
    assert.equal(hlod.inspectStats().fineCells, 1);

    // Retreat below exit threshold (dist = 200 -> diameterPx = 124.7 px <= 156): returns to proxy.
    assert.equal(hlod.update({ x: 0, y: 0, z: 200 }, 1.732, 720, false), true);
    assert.equal(hlod.inspectStats().proxyCells, 1);
    assert.equal(hlod.visibleGlassCount, 1);

    // Styling a fine component at far distance forces fine immediately; clearing lets update return to proxy.
    comp2StyleVisible = true;
    assert.equal(hlod.setComponentForcedFine(11, 1, true), true);
    assert.equal(hlod.inspectStats().fineCells, 1);
    assert.equal(hlod.visibleGlassCount, 2);
    assert.equal(scene.activeInstanceCount, 3);
    assert.equal(hlod.update({ x: 0, y: 0, z: 500 }, 1.732, 720, false), false);
    hlod.setComponentForcedFine(11, 1, false);
    assert.equal(hlod.update({ x: 0, y: 0, z: 500 }, 1.732, 720, false), true);
    assert.equal(hlod.inspectStats().proxyCells, 1);

    // Global explode forces fine immediately even at 500 m; disabling allows return to proxy.
    assert.equal(hlod.setExplodeForcedFine(true, [11]), true);
    assert.equal(hlod.inspectStats().fineCells, 1);
    hlod.setExplodeForcedFine(false);
    assert.equal(hlod.update({ x: 0, y: 0, z: 500 }, 1.732, 720, false), true);
    assert.equal(hlod.inspectStats().proxyCells, 1);

    // Model hide zeroes active instances and glass count; restore brings proxy back cleanly.
    hlod.setModelVisible(11, false);
    assert.equal(hlod.visibleGlassCount, 0);
    assert.equal(scene.activeInstanceCount, 0);
    hlod.setModelVisible(11, true);
    assert.equal(hlod.visibleGlassCount, 1);
    assert.equal(scene.activeInstanceCount, 2);

    hlod.unregisterModel(11);
    assert.equal(hlod.visibleGlassCount, 0);
    for (const h of handles) {
      scene.removeInstance(h);
    }
    scene.unregisterResource(res);
  } finally {
    hlod.clear();
    scene.destroy();
  }
  assert.equal(fixture.stats().backingCount, 0, 'Zero GPU buffer backings may leak after destroy');

  // 3. If real top_instanced_hlod bundle is present in .tmp/.build, verify manifest + root.bin HLOD contract.
  const hlodManifestPath = path.resolve('.tmp/.build/instanced_mzn_hlod/top_instanced_hlod.mzn.json');
  if (fs.existsSync(hlodManifestPath)) {
    const manifest = readMznManifest(JSON.parse(fs.readFileSync(hlodManifestPath, 'utf8')));
    assert.ok(manifest.hlodCells !== undefined && manifest.hlodCells.length > 0);
    const rootRaw = fs.readFileSync(path.resolve('.tmp/.build/instanced_mzn_hlod/top_instanced_hlod.root.bin'));
    const hdr = new Uint32Array(rootRaw.buffer, rootRaw.byteOffset, 16);
    assert.notEqual(hdr[3]! & MZRT_FLAG_BODY_ZSTD, 0);
    const compLen = new DataView(rootRaw.buffer, rootRaw.byteOffset + 64, 4).getUint32(0, true);
    const body = zlib.zstdDecompressSync(
      new Uint8Array(rootRaw.buffer, rootRaw.byteOffset + 68, compLen)
    );
    const canonical = new Uint8Array(hdr[2]!);
    canonical.set(rootRaw.subarray(0, 64), 0);
    canonical.set(body, 64);
    new DataView(canonical.buffer).setUint32(12, hdr[3]! & ~MZRT_FLAG_BODY_ZSTD, true);
    const parsed = parseMznRootBin(canonical.buffer, true);
    let totalFine = 0;
    let totalProxy = 0;
    for (const cell of manifest.hlodCells!) {
      assert.ok(cell.proxyInstanceCount > 0 && cell.fineInstanceCount > 0);
      totalProxy += cell.proxyInstanceCount;
      totalFine += cell.fineInstanceCount;
      for (let i = cell.proxyInstanceStart; i < cell.proxyInstanceStart + cell.proxyInstanceCount; i++) {
        assert.equal(parsed.instances[i]!.flags & 1, 0, 'Proxy instance must have flags bit0=0 for legacy compat');
      }
      for (let i = cell.fineInstanceStart; i < cell.fineInstanceStart + cell.fineInstanceCount; i++) {
        assert.equal(parsed.instances[i]!.flags & 1, 1, 'Fine instance must have flags bit0=1');
      }
    }
    assert.ok(totalFine > 10_000, `Expected >10k fine instances covered by HLOD cells, got ${totalFine}`);
    assert.ok(totalProxy < 200, `Expected compact proxy instance count, got ${totalProxy}`);
  }
});
